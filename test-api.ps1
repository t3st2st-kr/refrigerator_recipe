# Tests OpenRouter text generation and image recognition. Never prints the API key.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing

$cfg = @{}
Get-Content (Join-Path $PSScriptRoot '.env') | ForEach-Object {
  if ($_ -match '^\s*([^#=\s]+)\s*=\s*(.*?)\s*$') { $cfg[$Matches[1]] = $Matches[2].Trim('"', "'") }
}
$base = $cfg['OPENROUTER_BASE_URL']
$headers = @{ Authorization = "Bearer $($cfg['OPENROUTER_API_KEY'])"; 'Content-Type' = 'application/json; charset=utf-8' }

$TEXT_MODEL  = 'nvidia/nemotron-3-ultra-550b-a55b:free'
$VISION_MODEL = 'nvidia/nemotron-3.5-super-vl:free'

function Invoke-Chat($model, $messages) {
  $body = @{ model = $model; messages = $messages; max_tokens = 600 } | ConvertTo-Json -Depth 10
  $bytes = [Text.Encoding]::UTF8.GetBytes($body)
  $sw = [Diagnostics.Stopwatch]::StartNew()
  try {
    $resp = Invoke-WebRequest -Uri "$base/chat/completions" -Method Post -Headers $headers -Body $bytes -TimeoutSec 180 -UseBasicParsing
    $ms = New-Object IO.MemoryStream
    $resp.RawContentStream.Position = 0; $resp.RawContentStream.CopyTo($ms)
    $r = [Text.Encoding]::UTF8.GetString($ms.ToArray()) | ConvertFrom-Json
  } catch {
    $detail = ''
    if ($_.ErrorDetails.Message) { $detail = $_.ErrorDetails.Message }
    return @{ ok = $false; error = "$($_.Exception.Message) $detail" }
  }
  $sw.Stop()
  return @{ ok = $true; sec = [math]::Round($sw.Elapsed.TotalSeconds, 1); msg = $r.choices[0].message; model = $r.model; usage = $r.usage }
}

# ---- Test 1: text generation ----
Write-Host "=== [1] Text generation: $TEXT_MODEL ==="
$t = Invoke-Chat $TEXT_MODEL @(@{ role = 'user'; content = '한국의 수도는 어디인지 한 문장으로 답하고, 1부터 5까지의 합도 알려줘.' })
if ($t.ok) { Write-Host "OK ($($t.sec)s) served by: $($t.model)"; Write-Host "Answer: $($t.msg.content)" } else { Write-Host "FAILED: $($t.error)" }

# ---- Test 2: image recognition ----
Write-Host "`n=== [2] Image recognition: $VISION_MODEL ==="
$png = Join-Path $env:TEMP 'or_test_image.png'
$bmp = New-Object Drawing.Bitmap 400, 250
$g = [Drawing.Graphics]::FromImage($bmp)
$g.Clear([Drawing.Color]::White)
$g.FillEllipse([Drawing.Brushes]::Red, 30, 60, 130, 130)
$g.FillRectangle([Drawing.Brushes]::Blue, 220, 60, 140, 130)
$g.DrawString('HELLO', (New-Object Drawing.Font 'Arial', 24, ([Drawing.FontStyle]::Bold)), [Drawing.Brushes]::Black, 140, 195)
$g.Dispose(); $bmp.Save($png, [Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
Write-Host "Test image: red circle (left), blue square (right), text 'HELLO' below"
$b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($png))
$content = @(
  @{ type = 'text'; text = 'Describe this image: which shapes and colors do you see, and what text is written?' },
  @{ type = 'image_url'; image_url = @{ url = "data:image/png;base64,$b64" } }
)
$v = Invoke-Chat $VISION_MODEL @(@{ role = 'user'; content = $content })
if ($v.ok) { Write-Host "OK ($($v.sec)s) served by: $($v.model)"; Write-Host "Answer: $($v.msg.content)" } else { Write-Host "FAILED: $($v.error)" }
