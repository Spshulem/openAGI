param(
    [Parameter(Mandatory)][string]$Path,
    [Parameter(Mandatory)][string]$Version
)

$ErrorActionPreference = 'Stop'
$report = Join-Path $env:RUNNER_TEMP ('openagi-smoke-' + [guid]::NewGuid() + '.json')
try {
    $exe = (Resolve-Path -LiteralPath $Path).Path
    $p = Start-Process -FilePath $exe -ArgumentList "--self-test `"--self-test-output=$report`"" -PassThru
    if (-not $p.WaitForExit(180000)) { $p.Kill(); throw 'Native self-test timed out after 180s' }
    if (Test-Path -LiteralPath $report) { Get-Content -LiteralPath $report }
    if ($p.ExitCode -ne 0) { throw "Native self-test exited with $($p.ExitCode)" }
    $result = Get-Content -LiteralPath $report -Raw | ConvertFrom-Json
    if ($result.ok -ne $true -or $result.version -ne "$Version.0") {
        throw "Native self-test failed or reported an unexpected app version ($($result.version))"
    }
} finally {
    Remove-Item -LiteralPath $report -ErrorAction SilentlyContinue
}
