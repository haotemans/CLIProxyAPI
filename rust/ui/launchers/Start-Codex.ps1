[CmdletBinding()]
param(
    [ValidateSet('account', 'api-key')]
    [string] $Mode = 'account',
    [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$')]
    [string] $ProfileName = 'personal'
)

$ErrorActionPreference = 'Stop'
if (-not $env:LOCALAPPDATA) { throw 'LOCALAPPDATA is not available.' }
$cli = Get-Command codex -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $cli) { throw 'Install the official Codex CLI, then open a new PowerShell window.' }

# Only create folders owned by this launcher; refuse junctions/symlinks below LocalAppData.
$profileHome = $env:LOCALAPPDATA
foreach ($segment in @('RouteDeck', 'Codex', $Mode, $ProfileName)) {
    $profileHome = Join-Path $profileHome $segment
    if (-not (Test-Path -LiteralPath $profileHome)) {
        New-Item -Path $profileHome -ItemType Directory | Out-Null
    }
    $entry = Get-Item -LiteralPath $profileHome -Force
    if (-not $entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'The RouteDeck profile folder is not a regular directory.'
    }
}
# The file backend is selected per command to avoid a shared system credential entry.
$authOverride = 'cli_auth_credentials_store=file'
$previous = @{}
foreach ($name in @('CODEX_HOME', 'OPENAI_API_KEY', 'CODEX_API_KEY')) {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
try {
    $env:CODEX_HOME = $profileHome
    Remove-Item Env:OPENAI_API_KEY, Env:CODEX_API_KEY -ErrorAction SilentlyContinue
    & $cli.Source -c $authOverride login status
    if ($LASTEXITCODE -ne 0) {
        if ($Mode -eq 'account') {
            & $cli.Source -c $authOverride login
        } else {
            $secure = Read-Host 'OpenAI API key (input hidden)' -AsSecureString
            if ($secure.Length -eq 0) { throw 'No API key entered.' }
            $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
            try {
                [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) | & $cli.Source -c $authOverride login --with-api-key
            } finally {
                [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
                $secure.Dispose()
            }
        }
        if ($LASTEXITCODE -ne 0) { throw 'Codex login did not finish. The profile was not launched.' }
    }
    & $cli.Source -c $authOverride
    if ($LASTEXITCODE -ne 0) { throw "Codex exited with code $LASTEXITCODE." }
} finally {
    foreach ($name in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process')
    }
}
