param(
    [Parameter(Mandatory)][string]$PublishDir,
    [Parameter(Mandatory)][string]$OutputDir,
    [Parameter(Mandatory)][string]$Version,
    [switch]$Sign
)

$ErrorActionPreference = 'Stop'
if ($Version -cnotmatch '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$') { throw 'Expected a three-part app version' }
$source = (Resolve-Path $PublishDir).Path
$output = (New-Item -ItemType Directory -Force $OutputDir).FullName
$inno = "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe"
$spec = Join-Path $PSScriptRoot '..\installer\OpenAGI.iss'
$name = 'OpenAGI-Setup-x64.exe'
$thumb = $env:WINDOWS_SIGNING_CERT_THUMBPRINT
$imported = @()
$keyFile = $null

function Assert-Signed([string]$File) {
    $sig = Get-AuthenticodeSignature -LiteralPath $File
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Thumbprint -ne $thumb -or -not $sig.TimeStamperCertificate) {
        throw "Expected a trusted, timestamped OpenAGI signature: $File ($($sig.Status))"
    }
}

function Build-Installer([string]$AppVersion, [string]$Destination, [string[]]$SignArgs = @(), [string]$Payload = $source) {
    $argsForInno = @("/DAppVersion=$AppVersion", "/DSourceDir=$Payload", "/O$Destination") + $SignArgs + @($spec)
    & $inno @argsForInno
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath (Join-Path $Destination $name))) {
        throw "Inno Setup failed for $AppVersion (exit $LASTEXITCODE)"
    }
}

try {
    if ($Sign) {
        if ($thumb -notmatch '^[A-Fa-f0-9]{40}$' -or -not $env:WINDOWS_SIGNING_PFX_BASE64 -or -not $env:WINDOWS_SIGNING_PFX_PASSWORD) {
            throw 'Windows Authenticode signing is required. Configure the windows-release environment.'
        }
        $sdkBin = "${env:ProgramFiles(x86)}\Windows Kits\10\bin"
        $signtool = (Get-ChildItem "$sdkBin\*\x64\signtool.exe" | Sort-Object { [version]$_.Directory.Parent.Name } -Descending | Select-Object -First 1).FullName
        if (-not $signtool) { throw 'Windows SDK SignTool is missing' }
        $keyFile = Join-Path $env:RUNNER_TEMP ("openagi-sign-" + [guid]::NewGuid() + '.pfx')
        [IO.File]::WriteAllBytes($keyFile, [Convert]::FromBase64String($env:WINDOWS_SIGNING_PFX_BASE64))
        $password = ConvertTo-SecureString $env:WINDOWS_SIGNING_PFX_PASSWORD -AsPlainText -Force
        $imported = @(Import-PfxCertificate -FilePath $keyFile -CertStoreLocation Cert:\CurrentUser\My -Password $password)
        Remove-Item -LiteralPath $keyFile -Force
        if (-not ($imported | Where-Object { $_.Thumbprint -eq $thumb -and $_.HasPrivateKey })) {
            throw 'The signing PFX does not contain the configured OpenAGI certificate and key'
        }
        $timestamp = 'http://timestamp.digicert.com'
        $app = Join-Path $source 'OpenAGI.exe'
        & $signtool sign /sha1 $thumb /fd SHA256 /tr $timestamp /td SHA256 $app
        if ($LASTEXITCODE -ne 0) { throw 'Signing OpenAGI.exe failed' }
        Assert-Signed $app
        # Inno expands $q to a quote and $f to each file to sign (including its uninstaller).
        $toolArg = '/Sopenagi=$q{0}$q sign /sha1 {1} /fd SHA256 /tr {2} /td SHA256 $f' -f $signtool, $thumb, $timestamp
        Build-Installer $Version $output @('/DSignedRelease=1', $toolArg)
        Assert-Signed (Join-Path $output $name)
    } else {
        Build-Installer $Version $output
        # Exercise the same AppId and per-user upgrade path using an older installer
        # registration and a placeholder executable. No dependency on an earlier release.
        $v = [version]$Version
        $prior = if ($v.Build -gt 0) { "$($v.Major).$($v.Minor).$($v.Build - 1)" }
            elseif ($v.Minor -gt 0) { "$($v.Major).$($v.Minor - 1).0" }
            elseif ($v.Major -gt 0) { "$($v.Major - 1).0.0" }
            else { throw 'Upgrade fixture requires a version above 0.0.0' }
        $previous = (New-Item -ItemType Directory -Force "$output-previous").FullName
        $fixture = (New-Item -ItemType Directory -Force "$output-previous-payload").FullName
        Set-Content -LiteralPath (Join-Path $fixture 'OpenAGI.exe') -Value 'old binary fixture'
        Build-Installer $prior $previous -Payload $fixture
        Set-Content -LiteralPath (Join-Path $previous 'version.txt') -Value $prior
    }
    $hex = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $output $name)).Hash.ToLowerInvariant()
    Set-Content -LiteralPath (Join-Path $output "$name.sha256") -Value "$hex  $name" -Encoding ascii
} finally {
    if ($keyFile -and (Test-Path -LiteralPath $keyFile)) { Remove-Item -LiteralPath $keyFile -Force }
    foreach ($cert in $imported) {
        Remove-Item -LiteralPath "Cert:\CurrentUser\My\$($cert.Thumbprint)" -DeleteKey
    }
}
