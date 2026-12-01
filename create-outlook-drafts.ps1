<# Creates unsent individual Outlook drafts from a CSV. This script NEVER calls Send(). Requires classic Microsoft Outlook for Windows and Windows PowerShell 5.1. #>
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$DataCsv,
    [Parameter(Mandatory=$true)][string]$AssetsFolder,
    [string]$TemplatePath = (Join-Path $PSScriptRoot 'landstar-property-campaign.html')
)
$ErrorActionPreference = 'Stop'
function Html([string]$value) { if ($null -eq $value) { return '' }; return [System.Net.WebUtility]::HtmlEncode($value) }
function Set-CidAttachment($mail, [string]$path, [string]$cid) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Required inline image missing: $path" }
    $attachment = $mail.Attachments.Add((Resolve-Path -LiteralPath $path).Path, 1, 0)
    $pa = $attachment.PropertyAccessor
    $pa.SetProperty('http://schemas.microsoft.com/mapi/proptag/0x3712001F', $cid)
    $ext = [IO.Path]::GetExtension($path).ToLowerInvariant()
    $mime = switch ($ext) { '.jpg' {'image/jpeg'} '.jpeg' {'image/jpeg'} '.png' {'image/png'} '.gif' {'image/gif'} '.bmp' {'image/bmp'} default { throw "Use PNG, JPG, GIF, or BMP for inline images: $path" } }
    $pa.SetProperty('http://schemas.microsoft.com/mapi/proptag/0x370E001F', $mime)
    return $attachment
}
if (-not (Test-Path -LiteralPath $DataCsv -PathType Leaf)) { throw "CSV not found: $DataCsv" }
if (-not (Test-Path -LiteralPath $TemplatePath -PathType Leaf)) { throw "HTML template not found: $TemplatePath" }
if (-not (Test-Path -LiteralPath $AssetsFolder -PathType Container)) { throw "Assets folder not found: $AssetsFolder" }
$rows = @(Import-Csv -LiteralPath $DataCsv)
if ($rows.Count -eq 0) { throw 'The CSV has no recipient rows.' }
$template = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $TemplatePath).Path)
$outlook = New-Object -ComObject Outlook.Application
foreach ($row in $rows) {
    if ([string]::IsNullOrWhiteSpace($row.RecipientEmail) -or $row.RecipientEmail -notmatch '^[^\s@]+@[^\s@]+\.[^\s@]+$') { throw "Invalid or empty RecipientEmail for row: $($row.RecipientFirstName)" }
    $htmlBody = $template
    foreach ($property in $row.PSObject.Properties) { $token = '{{' + $property.Name + '}}'; $htmlBody = $htmlBody.Replace($token, (Html ([string]$property.Value))) }
    $left = [regex]::Matches($htmlBody, '\{\{[A-Za-z0-9_]+\}\}') | ForEach-Object Value | Select-Object -Unique
    if ($left) { throw "Unfilled template tokens for $($row.RecipientEmail): $($left -join ', ')" }
    $logo = Join-Path $AssetsFolder 'landstar-logo.png'
    $hero = Join-Path $AssetsFolder 'property-hero.gif'
    if (-not (Test-Path -LiteralPath $hero -PathType Leaf)) { $hero = Join-Path $AssetsFolder 'property-hero.jpg' }
    $optionalMark = Join-Path $AssetsFolder 'agent-mark.png'
    if (-not (Test-Path -LiteralPath $logo -PathType Leaf)) { throw "Required LAND-STAR logo asset not supplied: $logo. Add the real logo file; do not substitute a recreated mark." }
    if (-not (Test-Path -LiteralPath $hero -PathType Leaf)) { throw "Required property image missing: $hero" }
    if (-not (Test-Path -LiteralPath $optionalMark -PathType Leaf)) { $htmlBody = [regex]::Replace($htmlBody, '(?s)\s*<!-- Optional: replace with a real agent/team mark.*?-->\s*<img src="cid:agent-mark".*?>', '') }
    $mail = $outlook.CreateItem(0)
    $mail.To = [string]$row.RecipientEmail
    $mail.Subject = "$($row.PropertyAddress) | LAND-STAR Real Estate"
    $mail.HTMLBody = $htmlBody
    [void](Set-CidAttachment $mail $logo 'landstar-logo')
    [void](Set-CidAttachment $mail $hero 'property-hero')
    if (Test-Path -LiteralPath $optionalMark -PathType Leaf) { [void](Set-CidAttachment $mail $optionalMark 'agent-mark') }
    # Display opens an editable compose window. The script intentionally does not send or save automatically.
    $mail.Display()
}
Write-Host "Opened $($rows.Count) individual unsent Outlook draft(s). The helper never sends or saves automatically."
