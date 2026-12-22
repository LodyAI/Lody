param(
  [ValidateSet('stable','next','nightly')][string]$Channel='stable',
  [ValidateSet('node','rust')][string]$Runtime='node',
  [string]$Auth='',
  [string]$E2eeOffer='',
  [switch]$NoStart,
  [switch]$Replace,
  [switch]$NoModifyPath,
  [switch]$Uninstall,
  [switch]$Purge,
  [switch]$RemoveFromAccount,
  [switch]$KeepAccount,
  [switch]$Yes
)
$ErrorActionPreference='Stop'
if($Runtime -eq 'rust'){throw 'The Rust daemon (-Runtime rust) is not supported on Windows yet; omit -Runtime to install the standard daemon.'}
if($PSBoundParameters.ContainsKey('E2eeOffer')){
  if(-not $E2eeOffer){throw 'Missing encrypted pairing command'}
  if($Auth){throw '-E2eeOffer cannot be combined with -Auth.'}
  if($NoStart){throw '-E2eeOffer pairs and starts this machine; it cannot be combined with -NoStart.'}
  if($E2eeOffer.Length -gt 32768 -or $E2eeOffer -notmatch '^[A-Za-z0-9_-]+$'){throw 'Invalid encrypted pairing command; copy it again from Lody.'}
}
$uninstallArgs=@('uninstall')
if($Purge){$uninstallArgs+='--purge'}
if($RemoveFromAccount){$uninstallArgs+='--remove-from-account'}
if($KeepAccount){$uninstallArgs+='--keep-account'}
if($Yes){$uninstallArgs+='--yes'}
if(-not $Uninstall -and $uninstallArgs.Count -gt 1){throw '-Purge, -RemoveFromAccount, -KeepAccount and -Yes only apply with -Uninstall'}
if($Uninstall -and $Auth){throw '-Auth cannot be combined with -Uninstall.'}
if($Uninstall -and $PSBoundParameters.ContainsKey('E2eeOffer')){throw '-E2eeOffer cannot be combined with -Uninstall.'}
if($Uninstall){
  # Prefer the installed program: uninstalling needs no download when it is intact.
  $dataDir=if($env:LODY_DATA_DIR){$env:LODY_DATA_DIR}else{Join-Path $HOME '.lody'}
  $service=Join-Path $dataDir 'daemon-managed\service.exe'
  if(Test-Path -LiteralPath $service -PathType Leaf){
    & $service @uninstallArgs
    exit $LASTEXITCODE
  }
  Write-Host 'The installed Lody program was not found; downloading the current release to run its uninstall.'
}
$base=if($env:LODY_INSTALL_BASE_URL){$env:LODY_INSTALL_BASE_URL.TrimEnd('/')}else{'__LODY_INSTALL_ORIGIN__'}
$origin=[Uri]$base
if($origin.Scheme -ne 'https' -and -not($origin.Scheme -eq 'http' -and $origin.IsLoopback)){throw 'Installer origin must use HTTPS'}
# RuntimeInformation is the most precise probe (it reports the OS architecture even from an
# emulated process), but Windows PowerShell 5.1 cannot resolve the type when .NET Framework
# predates 4.7.1 or its facade assembly is not loaded, where probing it yields null. The
# PROCESSOR_ARCHITEW6432/PROCESSOR_ARCHITECTURE variables predate .NET entirely, so they are
# always available on Windows; PROCESSOR_ARCHITEW6432 reveals the real OS architecture to a
# 32-bit process on a 64-bit OS.
$architecture=''
try{$architecture=[System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()}catch{}
if(-not $architecture){
  $archEnv=if($env:PROCESSOR_ARCHITEW6432){$env:PROCESSOR_ARCHITEW6432}else{$env:PROCESSOR_ARCHITECTURE}
  if($archEnv){$architecture=$archEnv.ToLowerInvariant()}
}
$platform=switch($architecture){'x64'{'win32-x64'} 'amd64'{'win32-x64'} 'arm64'{'win32-arm64'} default{throw 'Unsupported Windows architecture'}}
$tmp=Join-Path ([IO.Path]::GetTempPath()) ('lody-install-'+[Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($tmp) | Out-Null
try {
  # Windows PowerShell 5.1 negotiates TLS through ServicePointManager, where old .NET
  # Framework defaults may exclude TLS 1.2 while the release service requires it; additive
  # so newer protocols stay enabled. .NET Core (PowerShell 7+) ignores this API.
  try{[Net.ServicePointManager]::SecurityProtocol=[Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12}catch{}
  $response=Invoke-WebRequest -UseBasicParsing -Uri "$base/api/install/daemon/$Channel/$platform" -TimeoutSec 120
  if($response.Content.Length -gt 131072){throw 'Oversized release metadata'}
  $lines=([string]$response.Content).TrimEnd("`n").Split("`n")
  if($lines.Count -ne 11 -or $lines[0] -ne 'LODY-DAEMON-INSTALL-1' -or $lines[1] -ne 'lody-cloud' -or $lines[4] -ne $Channel -or $lines[5] -ne $platform -or $lines[6] -ne 'daemon.gz'){throw 'Release identity mismatch'}
  $distribution=if($Channel -eq 'next'){'lody-cloud-next-daemon'}else{'lody-cloud-daemon'}
  if($lines[2] -ne $distribution -or $lines[3] -notmatch '^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$'){throw 'Invalid release distribution/version'}
  foreach($index in @(7,9)){if($lines[$index] -notmatch '^[a-f0-9]{64}$'){throw 'Invalid SHA-256'}}
  foreach($index in @(8,10)){if($lines[$index] -notmatch '^[1-9][0-9]{0,9}$' -or [long]$lines[$index] -gt 1073741824){throw 'Invalid release size'}}
  $releaseBase="$base/api/runtimes/$distribution/$($lines[3])/$platform"
  $archive=Join-Path $tmp 'daemon.gz'; $exe=Join-Path $tmp 'daemon.exe'; $node=Join-Path $tmp 'node.gz'
  Write-Host "Downloading Lody $($lines[3]) for $platform..."
  Invoke-WebRequest -UseBasicParsing -Uri "$releaseBase/daemon.gz" -OutFile $archive -TimeoutSec 600
  if((Get-Item -LiteralPath $archive).Length -ne [long]$lines[8] -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $lines[7]){throw 'Downloaded archive failed SHA-256/size verification'}
  $inputStream=[IO.File]::OpenRead($archive); $outputStream=[IO.File]::Create($exe)
  $gzip=[IO.Compression.GZipStream]::new($inputStream,[IO.Compression.CompressionMode]::Decompress)
  try{$gzip.CopyTo($outputStream)}finally{$gzip.Dispose();$inputStream.Dispose();$outputStream.Dispose()}
  if((Get-Item -LiteralPath $exe).Length -ne [long]$lines[10] -or (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant() -ne $lines[9]){throw 'Executable failed SHA-256/size verification'}
  Invoke-WebRequest -UseBasicParsing -Uri "$releaseBase/node.gz" -OutFile $node -TimeoutSec 600
  & $exe __sea-install-node $node
  if($LASTEXITCODE -ne 0){throw 'Managed Node verification/installation failed'}
  if($Uninstall){
    & $exe @uninstallArgs
    if($LASTEXITCODE -ne 0){throw 'Uninstall did not complete'}
    return
  }
  if($NoStart -and $Auth){throw '-Auth connects and starts this machine; it cannot be combined with -NoStart.'}
  $installArgs=if($E2eeOffer){@('daemon','install','--e2ee-offer',$E2eeOffer)}elseif($NoStart){@('daemon','install')}elseif($Auth){@('daemon','install','--start','--autostart','--auth',$Auth)}else{@('daemon','install','--start','--autostart')}
  if($Replace){$installArgs+='--replace'}
  if($NoModifyPath){$installArgs+='--no-modify-path'}
  & $exe @installArgs
  if($LASTEXITCODE -ne 0){throw $(if($E2eeOffer){'Encrypted pairing did not finish; see the message above.'}else{'Daemon installation/start failed'})}
} finally {
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
