#Requires -PSEdition Desktop
param([Parameter(Mandatory=$true)][string]$ToolsDirectory, [string]$LavDirectory)
$ErrorActionPreference = 'Stop'
$project = (Get-Item -LiteralPath $PSScriptRoot).Parent.FullName
$fixtures = Join-Path $PSScriptRoot 'fixtures'
$tools = (Resolve-Path -LiteralPath $ToolsDirectory).Path
$ffmpeg = (Get-Item -LiteralPath (Join-Path $tools 'ffmpeg.exe')).FullName
$null = Get-Item -LiteralPath (Join-Path $tools 'ffprobe.exe')
$tempBase = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$scratch = Join-Path $tempBase ('eizo-media-test-' + [Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $scratch
try {
    # Exercise the shipped native verifier with real ffprobe output and local files only.
    $dll = Join-Path $scratch 'media-check.dll'
    $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    & $csc /nologo /target:library /codepage:65001 /r:System.Web.Extensions.dll "/out:$dll" (Join-Path $project 'windows/VideoHost.cs') (Join-Path $project 'windows/ChildProcessJob.cs')
    if ($LASTEXITCODE) { throw 'C# compilation failed' }
    $type = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($dll)).GetType('VideoHost', $true)
    $verifier = [Activator]::CreateInstance($type, $true)
    $flags = [Reflection.BindingFlags]'Instance,NonPublic'
    $type.GetField('bin',$flags).SetValue($verifier,$tools)
    $check = $type.GetMethod('CheckMedia',$flags)
    $failures = New-Object 'System.Collections.Generic.List[string]'
    function Check-Movie([string]$name, [string]$file, [double]$expected, [bool]$audio, [bool]$shouldPass) {
        $dir = (New-Item -ItemType Directory -Path (Join-Path $scratch $name)).FullName
        Copy-Item -LiteralPath $file -Destination (Join-Path $dir 'media.mp4')
        $accepted = $false
        try { $accepted = $check.Invoke($verifier,@($dir,$expected,$audio)) -gt 0 }
        catch {
            $problem = $_.Exception.GetBaseException()
            if ($problem.GetType().Name -ne 'UserError') { throw }
        }
        if ($accepted -ne $shouldPass) { $failures.Add("$name (accepted=$accepted)") }
    }

    $video = Join-Path $fixtures 'video-fragments.mp4'
    $audio = Join-Path $fixtures 'audio-fragments.mp4'
    $art = Join-Path $scratch 'cover.mp4'
    & $ffmpeg -nostdin -v error -i $audio -f lavfi -i 'color=blue:s=32x32:r=1:d=1' -map 0:a -map 1:v -c:a copy -c:v mjpeg -frames:v 1 -disposition:v:0 attached_pic $art
    if ($LASTEXITCODE) { throw 'Cover art fixture failed' }
    $short = Join-Path $scratch 'short-picture.mp4'
    & $ffmpeg -nostdin -v error -i $video -f lavfi -i 'anullsrc=r=48000:cl=mono' -map 0:v -map 1:a -c:v copy -c:a aac -t 12 $short
    if ($LASTEXITCODE) { throw 'Short video fixture failed' }
    $late = Join-Path $scratch 'late-picture.mp4'
    & $ffmpeg -nostdin -v error -itsoffset 5 -i $video -f lavfi -i 'anullsrc=r=48000:cl=mono' -map 0:v -map 1:a -c:v copy -c:a aac -t 6.5 $late
    if ($LASTEXITCODE) { throw 'Late video fixture failed' }

    Check-Movie 'full' (Join-Path $fixtures 'muxed-fragments.mp4') 1 $true $true
    Check-Movie 'video-only' $video 1 $false $true
    Check-Movie 'missing-audio' $video 1 $true $false
    Check-Movie 'wrong-container' (Join-Path $fixtures 'blue-frames.webm') 1 $false $false
    Check-Movie 'cover-only' $art 1 $true $false
    Check-Movie 'picture-ends-early' $short 12 $true $false
    Check-Movie 'picture-starts-late' $late 6.5 $true $true
    Check-Movie 'silent-outro' (Join-Path $fixtures 'short-muxed-audio.mp4') 1.5 $true $true
    if ($failures.Count) { throw ('Unexpected native results: ' + ($failures -join ', ')) }
    Write-Output '8 native media checks passed'
    & node (Join-Path $PSScriptRoot 'windows-playback.mjs') $tools $scratch $LavDirectory
    if ($LASTEXITCODE) { throw 'Saved MP4 playback check failed' }
} finally {
    $owned = (Resolve-Path -LiteralPath $scratch).Path
    if ([IO.Path]::GetDirectoryName($owned) -eq $tempBase -and [IO.Path]::GetFileName($owned) -match '^eizo-media-test-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $owned -Recurse -Force
    }
}
