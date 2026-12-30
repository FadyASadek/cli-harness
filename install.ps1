#Requires -Version 5.1
<#
.SYNOPSIS
    Checks for Node.js >= 22 and forwards all arguments unchanged to install.mjs.
#>
$ErrorActionPreference = 'Stop'

$nodeCmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $nodeCmd) {
    [Console]::Error.WriteLine('Error: Node.js >= 22 is required to install CLi-Harness, but "node" was not found on PATH.')
    exit 1
}

$versionRaw = (& $nodeCmd.Source -v | Select-Object -First 1)
$versionText = if ($null -ne $versionRaw) { $versionRaw.ToString().Trim() } else { '' }
if ($versionText -notmatch '^v(\d+)\.(\d+)\.(\d+)') {
    [Console]::Error.WriteLine("Error: Unable to determine Node.js version from ""$versionText"". Node.js >= 22 is required.")
    exit 1
}

$majorVersion = [int]$Matches[1]
if ($majorVersion -lt 22) {
    [Console]::Error.WriteLine("Error: Node.js >= 22 is required, but found $versionText at $($nodeCmd.Source).")
    exit 1
}

$installScript = Join-Path $PSScriptRoot 'install.mjs'
if (-not (Test-Path -LiteralPath $installScript)) {
    [Console]::Error.WriteLine("Error: Installer script not found at $installScript.")
    exit 1
}

function ConvertTo-Win32Arg([string]$Value) {
    if ($Value.Length -eq 0) {
        return '""'
    }
    if ($Value -notmatch '[\s"\\]') {
        return $Value
    }
    $result = '"'
    $backslashes = 0
    for ($i = 0; $i -lt $Value.Length; $i++) {
        $ch = $Value[$i]
        if ($ch -eq '\') {
            $backslashes++
        } elseif ($ch -eq '"') {
            $result += ('\' * ($backslashes * 2 + 1)) + '"'
            $backslashes = 0
        } else {
            if ($backslashes -gt 0) {
                $result += ('\' * $backslashes)
                $backslashes = 0
            }
            $result += $ch
        }
    }
    if ($backslashes -gt 0) {
        $result += ('\' * ($backslashes * 2))
    }
    return $result + '"'
}

$forwarded = New-Object System.Collections.Generic.List[string]
$forwarded.Add($installScript)
foreach ($item in $args) {
    if ($item -is [System.Array]) {
        $forwarded.Add(($item -join ','))
    } elseif ($null -eq $item) {
        $forwarded.Add('')
    } else {
        $forwarded.Add([string]$item)
    }
}

# "node" can be a .cmd launcher, and cmd.exe would interpret characters such as "&" in the arguments.
$nodeExe = (& $nodeCmd.Source -p 'process.execPath' | Select-Object -First 1)

if ($IsWindows -eq $false) {
    $argArray = $forwarded.ToArray()
    & $nodeExe @argArray
    exit $LASTEXITCODE
}

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $nodeExe
$psi.UseShellExecute = $false
$psi.Arguments = ($forwarded | ForEach-Object { ConvertTo-Win32Arg $_ }) -join ' '

$proc = [System.Diagnostics.Process]::Start($psi)
$proc.WaitForExit()
exit $proc.ExitCode
