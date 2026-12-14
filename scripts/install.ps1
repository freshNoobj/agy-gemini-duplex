# SPDX-License-Identifier: GPL-3.0-or-later
<#
.SYNOPSIS
    Install agy-gemini-duplex into the Antigravity local plugin directory and
    register the Chrome Native Messaging host for the Inbound channel.

.DESCRIPTION
    Steps:
      0. Validate -InstallDir before anything else: reject the repository root,
         any ancestor of the repository root, and any directory *inside* the
         checkout; refuse to clear a non-empty directory that does not carry
         agy-gemini-duplex plugin markers. Nothing is deleted when this fails.
      1. Require Node.js >= 22.0.0.
      2. Run `npm run verify:all` in the repository root (unless -SkipVerify).
      3. Copy the runtime bundle into -InstallDir, including a root plugin.json
         copied from .antigravity-plugin/plugin.json for local discovery.
      4. Create and register the Native Messaging host:
         com.agy_gemini_duplex.inbound_host.
      5. Validate with `agy plugin validate --strict .` when the agy CLI exists.
      6. Print extension loading and Sidecar startup instructions.

.PARAMETER ExtensionId
    The 32-character Chrome extension ID of the unpacked
    extensions/inbound-approval-mv3 extension. Recommended: load the extension
    first, copy its ID, then re-run this script with -ExtensionId <id>.

.PARAMETER SkipVerify
    Skip `npm run verify:all` (not recommended).

.PARAMETER InstallDir
    Target Antigravity plugin directory. Defaults to
    %USERPROFILE%\.gemini\config\plugins\agy-gemini-duplex.

.PARAMETER CheckOnly
    Validate -InstallDir and the state of the target directory, print the
    verdict, and exit without touching the filesystem. Exit code 0 means the
    installation path is allowed; non-zero means it would be refused.

.EXAMPLE
    pwsh -File .\scripts\install.ps1

.EXAMPLE
    pwsh -File .\scripts\install.ps1 -ExtensionId abcdefghijklmnopabcdefghijklmnop

.NOTES
    Licensed GPL-3.0-or-later. The source repository must NOT contain a root
    plugin.json or AGENTS.md; only the installed copy receives plugin.json.
#>
[CmdletBinding()]
param(
    [string]$ExtensionId = "",
    [switch]$SkipVerify,
    [switch]$CheckOnly,
    [string]$InstallDir = "$env:USERPROFILE\.gemini\config\plugins\agy-gemini-duplex"
)

$ErrorActionPreference = 'Stop'
$NativeHostName = 'com.agy_gemini_duplex.inbound_host'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

# Marker files that prove a directory belongs to a previous agy-gemini-duplex
# install. `.antigravity-plugin\plugin.json` and a plugin.json that references
# agy-gemini-duplex are checked separately because they are inspected by
# content.
$LegacyMarkerFiles = @(
    '.agy-gemini-duplex.installed.json',
    '.agy-gemini-duplex-install.json',
    '.installed-by-agy-gemini-duplex',
    '.agy-gemini-duplex'
)

function Write-Step {
    param([string]$Message)
    Write-Host ""
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Write-Note {
    param([string]$Message)
    Write-Host "    $Message" -ForegroundColor DarkGray
}

function Fail {
    param([string]$Message)
    Write-Host ""
    Write-Host "[ERROR] $Message" -ForegroundColor Red
    exit 1
}

function Write-Utf8NoBom {
    param([string]$Path, [string]$Content)
    $encoding = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $encoding)
}

function Resolve-RealPath {
    <#
        Absolute, symlink-resolved form of a path. Missing trailing segments are
        appended to the resolved form of the deepest existing ancestor, so this
        works for directories that have not been created yet. One level of
        symbolic link / junction redirection is followed (Windows PowerShell
        5.1 has no recursive ResolveLinkTarget).
    #>
    param([string]$Path)

    $full = [System.IO.Path]::GetFullPath($Path)
    $tail = New-Object System.Collections.Generic.List[string]
    $existing = $full
    while (-not (Test-Path -LiteralPath $existing)) {
        $parent = [System.IO.Path]::GetDirectoryName($existing)
        if ([string]::IsNullOrEmpty($parent) -or $parent -eq $existing) { break }
        $tail.Insert(0, [System.IO.Path]::GetFileName($existing))
        $existing = $parent
    }

    $real = $existing
    try {
        $item = Get-Item -LiteralPath $existing -Force -ErrorAction Stop
        $linkType = $item.PSObject.Properties['LinkType']
        $targets = $item.PSObject.Properties['Target']
        if ($null -ne $linkType -and $linkType.Value -and $null -ne $targets -and $targets.Value) {
            $target = @($targets.Value)[0]
            if (-not [System.IO.Path]::IsPathRooted($target)) {
                $target = Join-Path ([System.IO.Path]::GetDirectoryName($existing)) $target
            }
            $real = [System.IO.Path]::GetFullPath($target)
        } else {
            $real = $item.FullName
        }
    } catch {
        $real = $existing
    }

    if ($tail.Count -gt 0) {
        $real = Join-Path $real ($tail -join [System.IO.Path]::DirectorySeparatorChar)
    }
    return [System.IO.Path]::GetFullPath($real)
}

function ConvertTo-ComparablePath {
    <#
        Canonical form for path identity comparisons: full path, trailing
        separators removed (drive roots keep theirs), forward slashes, lower
        case. Windows path comparison must be case-insensitive.
    #>
    param([string]$Path)

    $full = [System.IO.Path]::GetFullPath($Path)
    $trimmed = $full
    while ($trimmed.Length -gt 1 -and ($trimmed.EndsWith('\') -or $trimmed.EndsWith('/'))) {
        if ($trimmed -match '^[A-Za-z]:[\\/]$') { break }
        $trimmed = $trimmed.Substring(0, $trimmed.Length - 1)
    }
    return $trimmed.Replace('\', '/').ToLowerInvariant()
}

function Test-SamePath {
    param([string]$Left, [string]$Right)
    return (ConvertTo-ComparablePath $Left) -eq (ConvertTo-ComparablePath $Right)
}

function Test-DescendantPath {
    <#
        True only when $Candidate is *below* $Ancestor on an exact path
        boundary. 'C:\path\to\agy-gemini-duplex-backup' is NOT a descendant of
        'C:\path\to\agy-gemini-duplex'.
    #>
    param([string]$Candidate, [string]$Ancestor)

    $c = ConvertTo-ComparablePath $Candidate
    $a = ConvertTo-ComparablePath $Ancestor
    if (-not $a.EndsWith('/')) { $a = "$a/" }
    return ($c.Length -gt $a.Length) -and $c.StartsWith($a, [System.StringComparison]::Ordinal)
}

function Get-InstallTargetState {
    <#
        Classify the target directory:
          absent          - does not exist, safe to create
          empty           - exists and holds no entries, safe to use
          owned           - holds agy-gemini-duplex plugin markers, safe to replace
          foreign         - holds unknown files, must NOT be cleared
          not-a-directory - a file sits at the target path, must NOT be used
    #>
    param([string]$Directory)

    if (-not (Test-Path -LiteralPath $Directory)) {
        return [pscustomobject]@{ State = 'absent'; Detail = 'does not exist yet' }
    }

    $item = Get-Item -LiteralPath $Directory -Force -ErrorAction SilentlyContinue
    if ($null -eq $item -or -not $item.PSIsContainer) {
        return [pscustomobject]@{ State = 'not-a-directory'; Detail = 'existing path is not a directory' }
    }

    $children = @(Get-ChildItem -LiteralPath $Directory -Force -ErrorAction SilentlyContinue)
    if ($children.Count -eq 0) {
        return [pscustomobject]@{ State = 'empty'; Detail = 'existing directory is empty' }
    }

    $markers = New-Object System.Collections.Generic.List[string]

    $nestedManifest = Join-Path $Directory '.antigravity-plugin\plugin.json'
    if (Test-Path -LiteralPath $nestedManifest -PathType Leaf) {
        $markers.Add('.antigravity-plugin\plugin.json')
    }

    $rootManifest = Join-Path $Directory 'plugin.json'
    if (Test-Path -LiteralPath $rootManifest -PathType Leaf) {
        try {
            $manifestText = [System.IO.File]::ReadAllText($rootManifest)
            if ($manifestText -match '(?i)agy-gemini-duplex') {
                $markers.Add('plugin.json (references agy-gemini-duplex)')
            }
        } catch {
            # An unreadable manifest is not proof of ownership; keep looking.
        }
    }

    foreach ($legacy in $LegacyMarkerFiles) {
        if (Test-Path -LiteralPath (Join-Path $Directory $legacy) -PathType Leaf) {
            $markers.Add($legacy)
        }
    }

    if ($markers.Count -gt 0) {
        return [pscustomobject]@{ State = 'owned'; Detail = ($markers -join ', ') }
    }

    $sample = (($children | Select-Object -First 5 | ForEach-Object { $_.Name }) -join ', ')
    return [pscustomobject]@{ State = 'foreign'; Detail = $sample }
}

function Assert-InstallPathSafe {
    <#
        Bidirectional containment guard: the target must not be the repository
        root, an ancestor of it, or a directory inside the checkout. Each
        directory will be wiped before copying, so a wide target would delete
        unrelated files.
    #>
    param([string]$InstallPath, [string]$RepoPath)

    $volumeRoot = [System.IO.Path]::GetPathRoot($InstallPath)
    if ([string]::IsNullOrWhiteSpace($InstallPath) -or [string]::IsNullOrWhiteSpace($volumeRoot)) {
        Fail "Refusing to use an empty or drive-relative -InstallDir: '$InstallPath'."
    }
    if (Test-SamePath $InstallPath $volumeRoot) {
        Fail "Refusing to use a filesystem root as -InstallDir: '$InstallPath'."
    }

    $profileRoot = [string]$env:USERPROFILE
    if (-not [string]::IsNullOrWhiteSpace($profileRoot)) {
        $profileReal = Resolve-RealPath $profileRoot
        if (Test-SamePath $InstallPath $profileReal) {
            Fail "Refusing to install directly into the user profile root ('$profileReal'). Use a dedicated plugin directory."
        }
        if (Test-DescendantPath $profileReal $InstallPath) {
            Fail "Refusing to install into '$InstallPath', which is a parent of the user profile directory."
        }
    }

    if (Test-SamePath $InstallPath $RepoPath) {
        Fail "Refusing to install into the repository root: '$InstallPath'."
    }
    if (Test-DescendantPath $RepoPath $InstallPath) {
        Fail "Refusing to install into an ancestor of the repository root: '$InstallPath' (repository root: '$RepoPath')."
    }
    if (Test-DescendantPath $InstallPath $RepoPath) {
        Fail "Refusing to install into a directory inside the repository: '$InstallPath' (repository root: '$RepoPath'). Choose a directory outside the checkout, for example $env:USERPROFILE\.gemini\config\plugins\agy-gemini-duplex."
    }
}

function Assert-InstallTargetClearable {
    <#
        Gate in front of Remove-Item -Recurse -Force. Only a missing directory,
        an empty directory, or a directory that carries agy-gemini-duplex
        markers may be prepared for installation. Anything else aborts without
        deleting a single file.
    #>
    param([string]$InstallPath, $TargetState)

    switch ($TargetState.State) {
        'absent' { return }
        'empty' { return }
        'owned' { return }
        'not-a-directory' {
            Fail "Refusing to install into '$InstallPath': a non-directory entry already exists at that path. Nothing was changed."
        }
        'foreign' {
            Fail "Refusing to clear '$InstallPath': the directory is not empty and does not contain an agy-gemini-duplex install (no .antigravity-plugin\plugin.json, no plugin.json referencing agy-gemini-duplex, no legacy marker file). Existing files were left untouched. Found: $($TargetState.Detail)"
        }
        default {
            Fail "Internal error: unexpected install target state '$($TargetState.State)' for '$InstallPath'."
        }
    }
}

Write-Host "agy-gemini-duplex installer" -ForegroundColor Green
Write-Host "Repository: $RepoRoot"

# ---------------------------------------------------------------------------
# Step 0: path safety gate (runs before any side effect)
# ---------------------------------------------------------------------------
$installFull = Resolve-RealPath $InstallDir
$repoFull = Resolve-RealPath $RepoRoot

Assert-InstallPathSafe -InstallPath $installFull -RepoPath $repoFull

$targetState = Get-InstallTargetState -Directory $installFull
Assert-InstallTargetClearable -InstallPath $installFull -TargetState $targetState

if ($CheckOnly) {
    Write-Host ""
    Write-Host "Path check only: no files were changed." -ForegroundColor Cyan
    Write-Host "  Install directory : $installFull"
    Write-Host "  Repository root   : $repoFull"
    Write-Host "  Target state      : $($targetState.State) - $($targetState.Detail)"
    Write-Host "  Result            : install path is allowed." -ForegroundColor Green
    exit 0
}

# ---------------------------------------------------------------------------
# Step 1: Node.js >= 22
# ---------------------------------------------------------------------------
Write-Step "Step 1/6: checking Node.js >= 22.0.0"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Fail "Node.js was not found on PATH. Install Node.js 22 LTS or newer from https://nodejs.org/ and open a new terminal."
}

$nodeVersionRaw = (& node -v 2>$null)
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($nodeVersionRaw)) {
    Fail "Failed to run 'node -v'. Repair your Node.js installation (22 LTS or newer) and retry."
}
$nodeVersionRaw = ([string]$nodeVersionRaw).Trim()
if ($nodeVersionRaw -notmatch '^v?(\d+)\.(\d+)\.(\d+)') {
    Fail "Unrecognized Node.js version output '$nodeVersionRaw'. Node.js 22.0.0 or newer is required."
}
$nodeVersion = [version]("{0}.{1}.{2}" -f $Matches[1], $Matches[2], $Matches[3])
if ($nodeVersion -lt [version]'22.0.0') {
    Fail "Node.js 22.0.0 or newer is required, but found $nodeVersionRaw. Install Node.js 22 LTS from https://nodejs.org/ (or use nvm/fnm), reopen the terminal, and retry."
}
Write-Note "Node.js $nodeVersionRaw OK."

if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    Fail "npm was not found on PATH. Reinstall Node.js 22 LTS (npm is bundled) and retry."
}

# ---------------------------------------------------------------------------
# Step 2: repository verification
# ---------------------------------------------------------------------------
Write-Step "Step 2/6: running repository verification"

if ($SkipVerify) {
    Write-Note "Skipped because -SkipVerify was supplied. Run 'npm run verify:all' manually before release."
} else {
    Write-Note "npm run verify:all"
    $verifyExit = 1
    Push-Location $RepoRoot
    try {
        & npm run verify:all
        $verifyExit = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    if ($verifyExit -ne 0) {
        Fail "'npm run verify:all' failed with exit code $verifyExit. Fix the failing tests/compliance/plugin checks, or re-run with -SkipVerify only for a local emergency."
    }
    Write-Note "verify:all passed."
}

# ---------------------------------------------------------------------------
# Step 3: copy the plugin bundle
# ---------------------------------------------------------------------------
Write-Step "Step 3/6: copying plugin files into the install directory"

$copyItems = @(
    'mcp',
    'mcp_config.json',
    'rules',
    'skills',
    'assets',
    'extensions',
    'sidecars',
    'LICENSE',
    'NOTICE',
    'LICENSES',
    'README.md',
    'INSTALL.md',
    '.antigravity-plugin'
)

foreach ($item in $copyItems) {
    $source = Join-Path $RepoRoot $item
    if (-not (Test-Path -LiteralPath $source)) {
        Fail "Missing required bundle item '$item' at '$source'. Run the installer from a complete repository checkout."
    }
}
$sourcePluginManifest = Join-Path $RepoRoot '.antigravity-plugin\plugin.json'
if (-not (Test-Path -LiteralPath $sourcePluginManifest)) {
    Fail "Missing '.antigravity-plugin\plugin.json'; cannot create the installed plugin manifest."
}

$installFull = Resolve-RealPath $InstallDir
$repoFull = Resolve-RealPath $RepoRoot
Assert-InstallPathSafe -InstallPath $installFull -RepoPath $repoFull

# Re-run the gate immediately before clearing: the directory (or its contents)
# may have changed while `npm run verify:all` was running.
$targetState = Get-InstallTargetState -Directory $installFull
Assert-InstallTargetClearable -InstallPath $installFull -TargetState $targetState

if ($targetState.State -eq 'absent') {
    New-Item -ItemType Directory -Path $installFull -Force | Out-Null
} elseif ($targetState.State -eq 'owned') {
    Write-Note "Cleaning existing install directory: $installFull"
    Write-Note "Detected plugin markers: $($targetState.Detail)"
    Get-ChildItem -LiteralPath $installFull -Force | ForEach-Object {
        Remove-Item -LiteralPath $_.FullName -Recurse -Force
    }
} else {
    Write-Note "Using empty install directory: $installFull"
}

foreach ($item in $copyItems) {
    $source = Join-Path $RepoRoot $item
    $destination = Join-Path $installFull $item
    Copy-Item -LiteralPath $source -Destination $destination -Recurse -Force
}
Copy-Item -LiteralPath $sourcePluginManifest -Destination (Join-Path $installFull 'plugin.json') -Force
Write-Note "Installed bundle: $installFull"
Write-Note "Installed plugin manifest (for local discovery): $(Join-Path $installFull 'plugin.json')"

# ---------------------------------------------------------------------------
# Step 4: Native Messaging host for Inbound
# ---------------------------------------------------------------------------
Write-Step "Step 4/6: configuring the Chrome Native Messaging host"

$normalizedExtensionId = ''
if (-not [string]::IsNullOrWhiteSpace($ExtensionId)) {
    $normalizedExtensionId = $ExtensionId.Trim()
    $normalizedExtensionId = $normalizedExtensionId -replace '^chrome-extension://', ''
    $normalizedExtensionId = $normalizedExtensionId.TrimEnd('/')
    if ($normalizedExtensionId -notmatch '^[a-p]{32}$') {
        Fail "Invalid -ExtensionId '$ExtensionId'. Expected a 32-character Chrome extension ID (letters a-p). Copy it from chrome://extensions after loading 'extensions\inbound-approval-mv3' unpacked."
    }
}

$nativeHostDir = Join-Path $env:USERPROFILE '.agy-gemini-duplex\native-host'
New-Item -ItemType Directory -Path $nativeHostDir -Force | Out-Null

$nativeHostScript = Join-Path $installFull 'mcp\src\inbound\native-host.js'
if (-not (Test-Path -LiteralPath $nativeHostScript)) {
    Fail "Installed Native Messaging entry point is missing: $nativeHostScript"
}

$cmdPath = Join-Path $nativeHostDir 'run-native-host.cmd'
$cmdInstallPath = $installFull.Replace('%', '%%')
$cmdContent = @"
@echo off
setlocal
node "$cmdInstallPath\mcp\src\inbound\native-host.js" %*
exit /b %ERRORLEVEL%
"@
Write-Utf8NoBom -Path $cmdPath -Content ($cmdContent -replace "`r?`n", "`r`n")

$nativeHostManifestPath = Join-Path $nativeHostDir "$NativeHostName.json"
$manifest = [ordered]@{
    name        = $NativeHostName
    description = 'AGY Gemini Duplex Inbound Native Messaging Host'
    path        = $cmdPath
    type        = 'stdio'
    allowed_origins = @()
}

if ($normalizedExtensionId) {
    $manifest.allowed_origins = @("chrome-extension://$normalizedExtensionId/")
    Write-Note "allowed_origins: chrome-extension://$normalizedExtensionId/"
} else {
    $manifest.allowed_origins = @('chrome-extension://REPLACE_WITH_INBOUND_EXTENSION_ID/')
    $manifest['__comment'] = 'PLACEHOLDER: load extensions/inbound-approval-mv3 unpacked in chrome://extensions, copy its 32-character ID, then re-run scripts/install.ps1 -ExtensionId <id> (without -SkipVerify if desired). Chrome rejects this placeholder origin until it is replaced.'
    Write-Host ""
    Write-Host "    [ACTION REQUIRED] No -ExtensionId supplied." -ForegroundColor Yellow
    Write-Host "    1. Open chrome://extensions, enable Developer mode." -ForegroundColor Yellow
    Write-Host "    2. Load unpacked: $installFull\extensions\inbound-approval-mv3" -ForegroundColor Yellow
    Write-Host "    3. Copy the extension ID and re-run:" -ForegroundColor Yellow
    Write-Host "       pwsh -File `"$RepoRoot\scripts\install.ps1`" -ExtensionId <32-char-id>" -ForegroundColor Yellow
    Write-Host "    The current allowed_origins is a placeholder and will NOT authorize the extension." -ForegroundColor Yellow
}

$manifestJson = ($manifest | ConvertTo-Json -Depth 5)
Write-Utf8NoBom -Path $nativeHostManifestPath -Content ($manifestJson + "`r`n")

$registryPath = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$NativeHostName"
New-Item -Path $registryPath -Force | Out-Null
Set-ItemProperty -Path $registryPath -Name '(default)' -Value $nativeHostManifestPath
Write-Note "Native host launcher: $cmdPath"
Write-Note "Native host manifest: $nativeHostManifestPath"
Write-Note "Registry: $registryPath -> $nativeHostManifestPath"

# ---------------------------------------------------------------------------
# Step 5: optional agy CLI validation
# ---------------------------------------------------------------------------
Write-Step "Step 5/6: validating with the Antigravity CLI (optional)"

$agyCommand = Get-Command agy -ErrorAction SilentlyContinue
if ($agyCommand) {
    Write-Note "agy found at $($agyCommand.Source)"
    Push-Location $RepoRoot
    try {
        Write-Note "agy plugin validate --strict ."
        & agy plugin validate --strict .
        $agyValidateExit = $LASTEXITCODE
        if ($agyValidateExit -ne 0) {
            Write-Host "    [WARN] 'agy plugin validate --strict .' exited with code $agyValidateExit. The files are installed, but fix the reported issues before enabling the plugin." -ForegroundColor Yellow
        }
        Write-Note "agy plugin list"
        & agy plugin list
        if ($LASTEXITCODE -ne 0) {
            Write-Host "    [WARN] 'agy plugin list' failed; inspect the agy CLI configuration manually." -ForegroundColor Yellow
        }
    } finally {
        Pop-Location
    }
} else {
    Write-Note "agy CLI not found on PATH."
    Write-Host "    The plugin was installed directly to: $installFull" -ForegroundColor Yellow
    Write-Host "    Verify/enable it in Antigravity -> Customizations (local plugin discovery reads plugin.json from the install directory)." -ForegroundColor Yellow
    Write-Host "    If agy is installed later, run from the repository root:" -ForegroundColor Yellow
    Write-Host "      agy plugin validate --strict ." -ForegroundColor Yellow
    Write-Host "      agy plugin list" -ForegroundColor Yellow
}

# ---------------------------------------------------------------------------
# Step 6: final instructions
# ---------------------------------------------------------------------------
Write-Step "Step 6/6: installation complete"

$outboundExtension = Join-Path $installFull 'extensions\outbound-gemini-mv3'
$inboundExtension = Join-Path $installFull 'extensions\inbound-approval-mv3'

Write-Host ""
Write-Host "Installed plugin : $installFull" -ForegroundColor Green
Write-Host "Native host      : $NativeHostName" -ForegroundColor Green
Write-Host ""
Write-Host "Load the two MV3 extensions in chrome://extensions (Developer mode -> Load unpacked):" -ForegroundColor Cyan
Write-Host "  Outbound: $outboundExtension"
Write-Host "  Inbound : $inboundExtension"
Write-Host ""
Write-Host "Start the Sidecar control plane from the repository checkout:" -ForegroundColor Cyan
Write-Host "  cd `"$RepoRoot`""
Write-Host "  npm run sidecar"
Write-Host "  Sidecar: http://127.0.0.1:8789  (health: /healthz, panel: /)"
Write-Host ""
Write-Host "CDP media profile is isolated on port 9333 (flow.google.com / www.flowmusic.app)." -ForegroundColor Cyan
Write-Host "If you loaded the Inbound extension after this run, or its ID changed, re-run with -ExtensionId <id>." -ForegroundColor Yellow
Write-Host ""
