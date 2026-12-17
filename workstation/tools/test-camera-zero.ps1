$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
$app=Join-Path $root 'app'
$check=Join-Path $app ('camera-zero-check-'+[guid]::NewGuid().ToString('N')+'.exe')
try {
    $compiler=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    & $compiler /nologo /platform:x64 /target:exe /codepage:65001 "/reference:$app/颈部姿态三维工作站.exe" "/out:$check" (Join-Path $root 'src/HostApp/desktop/CameraZeroTests.cs')
    if($LASTEXITCODE -ne 0){throw 'Camera zero test build failed'}
    & $check
    if($LASTEXITCODE -ne 0){throw 'Camera zero checks failed'}
} finally {
    if(Test-Path -LiteralPath $check){Remove-Item -LiteralPath $check}
}
