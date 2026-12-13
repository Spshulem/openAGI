# Store submission input only. Never sign, install or attach this package to a release.
param(
    [Parameter(Mandatory)][string]$PublishDir,
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
    [switch]$ForStore
)
$ErrorActionPreference = 'Stop'
$source = (Resolve-Path -LiteralPath $PublishDir).Path
$template = Join-Path $PSScriptRoot '..\store'
[xml]$xml = Get-Content -LiteralPath (Join-Path $template 'AppxManifest.xml') -Raw
$identity = $xml.Package.Identity
# Major may not be zero, and revision is reserved for Store updates.
$major, $minor, $build = $Version.Split('.') | ForEach-Object { [uint16]$_ }
$storeVersion = "$([uint16]($major + 1)).$minor.$build.0"
$identity.SetAttribute('Version', $storeVersion)

if ($ForStore) {
    if ($env:WINDOWS_STORE_NAME -cnotmatch '^[A-Za-z0-9.-]{3,50}$' -or
        $env:WINDOWS_STORE_NAME -eq $identity.GetAttribute('Name') -or
        $env:WINDOWS_STORE_PUBLISHER -cnotmatch '^CN=\S[^\r\n]*$' -or
        $env:WINDOWS_STORE_PUBLISHER -eq $identity.GetAttribute('Publisher') -or
        [string]::IsNullOrWhiteSpace($env:WINDOWS_STORE_PUBLISHER_DISPLAY_NAME) -or
        $env:WINDOWS_STORE_PUBLISHER_DISPLAY_NAME -eq $xml.Package.Properties.PublisherDisplayName) {
        throw 'Set all three WINDOWS_STORE_* values exactly as assigned in Partner Center.'
    }
    $identity.SetAttribute('Name', $env:WINDOWS_STORE_NAME)
    $identity.SetAttribute('Publisher', $env:WINDOWS_STORE_PUBLISHER)
    $xml.Package.Properties.PublisherDisplayName = $env:WINDOWS_STORE_PUBLISHER_DISPLAY_NAME
}

$kit = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Windows Kits\10\bin'
$tool = Get-ChildItem -Path "$kit\10.*\x64\makeappx.exe" -File |
    Sort-Object { [version]$_.Directory.Parent.Name } -Descending | Select-Object -First 1
if (-not $tool) { throw 'Install the Windows 10 or 11 SDK with MakeAppx.' }
$scratch = Join-Path ([IO.Path]::GetTempPath()) ("oa-" + [guid]::NewGuid().ToString('N').Substring(0, 10))
$stage = Join-Path $scratch 'app'
$check = Join-Path $scratch 'check'
$package = Join-Path $scratch 'OpenAGI.msix'
New-Item -ItemType Directory -Path $stage | Out-Null
try {
    Get-ChildItem -LiteralPath $source -Force | Copy-Item -Destination $stage -Recurse
    Copy-Item -LiteralPath (Join-Path $template 'Assets') -Destination $stage -Recurse -Force
    $xml.Save((Join-Path $stage 'AppxManifest.xml'))
    & $tool.FullName pack /d $stage /p $package /o
    if ($LASTEXITCODE) { throw 'MSIX packaging or manifest validation failed' }
    & $tool.FullName unpack /p $package /d $check /o
    if ($LASTEXITCODE) { throw 'MSIX extraction failed' }

    [xml]$result = Get-Content -LiteralPath (Join-Path $check 'AppxManifest.xml') -Raw
    $actual = $result.Package.Identity
    foreach ($field in 'Name','Publisher','Version','ProcessorArchitecture') {
        if ($actual.GetAttribute($field) -cne $identity.GetAttribute($field)) { throw "Incorrect MSIX $field" }
    }
    if ($result.Package.Properties.PublisherDisplayName -cne $xml.Package.Properties.PublisherDisplayName) {
        throw 'Incorrect MSIX publisher display name'
    }
    foreach ($file in Get-ChildItem -LiteralPath $source -File -Recurse -Force) {
        $path = Join-Path $check ([IO.Path]::GetRelativePath($source, $file.FullName))
        if ((Get-FileHash -LiteralPath $file.FullName).Hash -ne (Get-FileHash -LiteralPath $path).Hash) {
            throw "Payload mismatch: $path"
        }
    }
    & "$PSScriptRoot\native-smoke.ps1" -Path (Join-Path $check 'OpenAGI.exe') -Version $Version
    if ($ForStore) {
        $output = Join-Path $PSScriptRoot '..\artifacts\store'
        New-Item -ItemType Directory -Path $output -Force | Out-Null
        Copy-Item -LiteralPath $package -Destination (Join-Path $output "OpenAGI-$storeVersion-x64.msix")
    }
} finally {
    Remove-Item -LiteralPath $scratch -Recurse -Force
}
