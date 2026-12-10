[CmdletBinding()]
param(
    [ValidateSet('account', 'api-key')]
    [string] $Mode = 'account'
)

$ErrorActionPreference = 'Stop'
$cli = Get-Command agy -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $cli) { throw 'Install the official Antigravity CLI, then open a new PowerShell window.' }

# Read the official CLI setting without writing or replacing existing client configuration.
$settingsPath = Join-Path $HOME '.gemini/antigravity-cli/settings.json'
$modelProvider = $null
if (Test-Path -LiteralPath $settingsPath -PathType Leaf) {
    $modelProvider = (Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json).modelProvider
}
if ($Mode -eq 'api-key' -and $modelProvider -cne 'gemini') {
    throw 'Set modelProvider to gemini in the official Antigravity CLI settings first. RouteDeck has not modified the file.'
}
if ($Mode -eq 'account' -and $modelProvider) {
    throw 'Remove modelProvider in the official Antigravity CLI settings before using Google account login.'
}
$previous = @{}
foreach ($name in @('GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL')) {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
try {
    # Do not pass a Gemini key to an inherited custom endpoint.
    Remove-Item Env:GEMINI_API_KEY, Env:GOOGLE_GEMINI_BASE_URL -ErrorAction SilentlyContinue
    if ($Mode -eq 'api-key') {
        $secure = Read-Host 'Gemini API key (input hidden)' -AsSecureString
        if ($secure.Length -eq 0) { throw 'No API key entered.' }
        $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        try {
            $env:GEMINI_API_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
        } finally {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
            $secure.Dispose()
        }
    }
    & $cli.Source
    if ($LASTEXITCODE -ne 0) { throw "Antigravity exited with code $LASTEXITCODE." }
} finally {
    foreach ($name in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process')
    }
}
