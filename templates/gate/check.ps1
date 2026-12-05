# Quality gate skeleton. Replace each { Skip-Unconfigured } with the project's real command
# (use { $true | Out-Null } for a step the project does not have). Until then the gate fails.
# Prints the success marker as a whole line only when every step passed.
$fail = $false
function Invoke-Step($name, [scriptblock]$body) {
  Write-Output "== $name"
  $global:LASTEXITCODE = 0
  $failed = $false
  try {
    $ErrorActionPreference = 'Stop'
    & $body
  } catch {
    $failed = $true
  }
  if ($failed -or $global:LASTEXITCODE -ne 0) { Write-Output "CHECK FAILED: $name"; $script:fail = $true }
}
function Skip-Unconfigured {
  Write-Output 'GATE_NOT_CONFIGURED: this step is a placeholder; put the real command in scripts/check.ps1'
  throw 'not configured'
}
Invoke-Step 'build' { Skip-Unconfigured }
Invoke-Step 'test' { Skip-Unconfigured }
Invoke-Step 'lint' { Skip-Unconfigured }
if ($fail) { exit 1 }
Write-Output '{{successMarker}}'
