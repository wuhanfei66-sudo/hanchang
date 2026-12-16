param([Parameter(Mandatory=$true)][string]$Tools)
$ErrorActionPreference='Stop'
$env:JAVA_HOME=Join-Path $Tools 'jdk/jdk-21.0.12.1+1'
$bin=Join-Path $Tools 'android-sdk/build-tools/35.0.0'
$env:Path="$env:JAVA_HOME/bin;$bin;$env:Path"
$lib=Join-Path $Tools 'android-sdk/platforms/android-35/android.jar'
Set-Location $PSScriptRoot
$output=Join-Path $PSScriptRoot 'build/output'
$apk=Join-Path $output 'HanSing-Offline-0.1.0-test.apk'
New-Item -ItemType Directory -Force -Path $output,'res/drawable','build/classes','build/dex' |Out-Null
if(!(Test-Path res/drawable/studio.png)){throw 'Missing offline icon'}
function Verify-Process {if($LASTEXITCODE -ne 0){throw "Build failed $LASTEXITCODE"}}
javac -encoding UTF-8 -source 8 -target 8 -classpath $lib -d build/classes Studio.java
Verify-Process
jar cf build/studio.jar -C build/classes .
Verify-Process
d8.bat --release --min-api 29 --lib $lib --output build/dex build/studio.jar
Verify-Process
aapt2 compile --dir res -o build/res.zip
Verify-Process
aapt2 link -I $lib --manifest AndroidManifest.xml -A assets -o build/app.apk build/res.zip
Verify-Process
jar uf build/app.apk -C build/dex classes.dex
Verify-Process
zipalign -f 4 build/app.apk build/aligned.apk
Verify-Process
if(!(Test-Path build/test.jks)){
 keytool -genkeypair -keystore build/test.jks -storepass android -keypass android -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 3650 -dname "CN=Offline Android Test"
 Verify-Process
}
apksigner.bat sign --ks build/test.jks --ks-pass pass:android --out $apk build/aligned.apk
Verify-Process
apksigner.bat verify --verbose $apk
Verify-Process
aapt dump permissions $apk
Verify-Process
