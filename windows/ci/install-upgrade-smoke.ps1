param(
    [Parameter(Mandatory)][string]$Path,
    [Parameter(Mandatory)][string]$Version,
    [string]$Previous,
    [switch]$Signed
)

$ErrorActionPreference = 'Stop'
$root = Join-Path $env:RUNNER_TEMP ('OpenAGI install ' + [guid]::NewGuid())
$app = Join-Path $root 'OpenAGI'
$exe = Join-Path $app 'OpenAGI.exe'
# Stable through updates; assert exactly one per-user registration at this key.
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{6C1D7E52-4B0B-4E5E-9E0A-0A9C3B1F7A11}_is1'
if (Test-Path $uninstallKey) { throw 'Installer smoke test requires a clean runner' }
New-Item -ItemType Directory $root | Out-Null
$flags = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /NOCLOSEAPPLICATIONS /NORESTARTAPPLICATIONS'

function Run-Setup([string]$Installer, [string]$Arguments) {
    $p = Start-Process -FilePath (Resolve-Path -LiteralPath $Installer).Path -ArgumentList $Arguments -PassThru
    if (-not $p.WaitForExit(180000)) { $p.Kill(); throw "Installer timed out: $Installer" }
    if ($p.ExitCode -ne 0) { throw "Installer exited with $($p.ExitCode): $Installer" }
}

function Assert-Installation([string]$Expected) {
    $registration = Get-ItemProperty -LiteralPath $uninstallKey
    if ($registration.DisplayVersion -ne $Expected -or $registration.InstallLocation.TrimEnd('\') -ne $app) {
        throw "Unexpected installer registration: version $($registration.DisplayVersion), path $($registration.InstallLocation)"
    }
    if (-not (Test-Path -LiteralPath $exe)) { throw 'Installed OpenAGI.exe is missing' }
}

function Assert-Signed([string]$File) {
    $sig = Get-AuthenticodeSignature -LiteralPath $File
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Thumbprint -ne $env:WINDOWS_SIGNING_CERT_THUMBPRINT -or -not $sig.TimeStamperCertificate) {
        throw "Expected a trusted, timestamped OpenAGI signature: $File ($($sig.Status))"
    }
}

try {
    $installer = (Resolve-Path -LiteralPath $Path).Path
    $checksum = (Get-Content -LiteralPath "$installer.sha256" -Raw).Trim()
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $installer).Hash.ToLowerInvariant()
    if ($checksum -cne "$actual  OpenAGI-Setup-x64.exe") { throw 'Installer checksum mismatch' }
    if ($Signed) { Assert-Signed $installer }
    if ($Previous) {
        $prior = (Get-Content -LiteralPath (Join-Path $Previous 'version.txt') -Raw).Trim()
        Run-Setup (Join-Path $Previous 'OpenAGI-Setup-x64.exe') "$flags /DIR=`"$app`" /LOG=`"$root\previous.log`""
        Assert-Installation $prior
        # An upgrade must use the original directory and replace the executable.
        Run-Setup $installer "$flags /LOG=`"$root\upgrade.log`""
    } else {
        Run-Setup $installer "$flags /DIR=`"$app`" /LOG=`"$root\install.log`""
    }
    Assert-Installation $Version
    $uninstaller = (Get-ItemPropertyValue -LiteralPath $uninstallKey -Name UninstallString).Trim('"')
    if (-not (Test-Path -LiteralPath $uninstaller)) { throw 'Uninstaller missing' }
    if ($Signed) { Assert-Signed $exe; Assert-Signed $uninstaller }
    & (Join-Path $PSScriptRoot 'native-smoke.ps1') -Path $exe -Version $Version
    Run-Setup $uninstaller "$flags /LOG=`"$root\uninstall.log`""
    if ((Test-Path -LiteralPath $uninstallKey) -or (Test-Path -LiteralPath $exe)) { throw 'Uninstall left the installed app or registration' }
} catch {
    Get-ChildItem -LiteralPath $root -Filter '*.log' | ForEach-Object { Get-Content -LiteralPath $_.FullName -Tail 40 }
    throw
}
