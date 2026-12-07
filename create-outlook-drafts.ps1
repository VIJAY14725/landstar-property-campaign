<# Creates unsent individual Outlook drafts from a CSV. This script NEVER calls Send(). Requires classic Microsoft Outlook for Windows and Windows PowerShell 5.1. #>
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$DataCsv,
    [Parameter(Mandatory=$true)][string]$AssetsFolder,
    [string]$TemplatePath = (Join-Path $PSScriptRoot 'landstar-property-campaign.html'),
    [ValidateRange(1,100)][int]$BatchLimit = 100
)
$ErrorActionPreference = 'Stop'
function Html([string]$value) { if ($null -eq $value) { return '' }; return [System.Net.WebUtility]::HtmlEncode($value) }
function Render-Highlight([string]$value) {
    $lines = [regex]::Split(($value -replace '_x000D_', ''), "`r`n|`r|`n")
    $rendered = @()
    for ($i = 0; $i -lt $lines.Count; $i++) {
        $line = $lines[$i]
        $bulletMarker = [regex]::Match($line, '^\s*(?:\u2022|-)\s+')
        $text = if ($bulletMarker.Success) { $line.Substring($bulletMarker.Length) } else { $line }
        $bullet = $i -eq 0 -or $bulletMarker.Success
        $bulletContent = if ($bullet) { '&#8226;' } else { '&nbsp;' }
        $rendered += '<tr><td width="24" valign="top" style="padding:2px 5px 5px 0;">' +
            $bulletContent + '</td><td style="padding:2px 0 5px;">' + (Html $text) + '</td></tr>'
    }
    return [string]::Join('', $rendered)
}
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
if ($rows.Count -gt $BatchLimit) { throw "The CSV contains $($rows.Count) rows; BatchLimit is $BatchLimit. Split the CSV or increase BatchLimit." }
function Normalize-TokenName([string]$name) {
    if ($name -match '^PREHEADER$') { return 'Preheader' }
    return $name
}
function Validate-RecipientLink([string]$value, [string]$email, [string]$path, [string]$expectedAuthority, [string[]]$requiredTokens) {
    try { $uri = [Uri]::new($value, [UriKind]::Absolute) }
    catch { throw "A signed recipient link is invalid: $value" }
    if ($uri.Scheme -ne 'https' -or $uri.AbsolutePath -ne $path -or
        ($expectedAuthority -and -not $uri.Authority.Equals($expectedAuthority, [StringComparison]::OrdinalIgnoreCase)) -or
        -not [string]::IsNullOrEmpty($uri.UserInfo) -or -not [string]::IsNullOrEmpty($uri.Fragment)) {
        throw "Recipient links must use the same HTTPS Campaign Builder host and the $path endpoint."
    }
    $query = @{}
    foreach ($part in $uri.Query.TrimStart('?').Split('&')) {
        if ([string]::IsNullOrEmpty($part)) { continue }
        $pair = $part -split '=', 2
        $name = [Uri]::UnescapeDataString($pair[0].Replace('+', ' '))
        $parameter = if ($pair.Count -gt 1) { [Uri]::UnescapeDataString($pair[1].Replace('+', ' ')) } else { '' }
        if ($query.ContainsKey($name)) { throw "Recipient link contains a duplicate $name parameter." }
        $query[$name] = $parameter
    }
    if ([string]$query['email'] -ine $email) { throw 'Recipient link email does not match the CSV recipient.' }
    foreach ($tokenName in $requiredTokens) {
        if ([string]::IsNullOrWhiteSpace([string]$query[$tokenName])) {
            throw "Recipient link is missing the signed $tokenName capability."
        }
    }
    return $uri
}
$template = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $TemplatePath).Path)
$optionalTokens = @('ALL_PROPERTIES_URL', 'DIRECTORY_URL', 'NEWSLETTER_URL', 'VIEW_IN_BROWSER_URL')
$tokenMatches = [regex]::Matches($template, '\{\{[A-Za-z0-9_]+\}\}') | ForEach-Object { Normalize-TokenName ([regex]::Match($_.Value, '[A-Za-z0-9_]+').Value) } | Where-Object { $optionalTokens -notcontains $_ } | Select-Object -Unique
$outlook = New-Object -ComObject Outlook.Application
$seenEmails = @{}
foreach ($row in $rows) {
    $rowNumber = [array]::IndexOf($rows, $row) + 2
    $email = ([string]$row.RecipientEmail).Trim()
    if ([string]::IsNullOrWhiteSpace($email) -or $email -notmatch '^[^\s@]+@[^\s@]+\.[^\s@]+$') { throw "Row $($rowNumber): Invalid or empty RecipientEmail." }
    if ($email -match '(@example\.(com|net)|\bplaceholder\b|recipient@example)') { throw "Row $($rowNumber): placeholder or sample RecipientEmail rejected: $email" }
    $normalizedEmail = $email.ToLowerInvariant()
    if ($seenEmails.ContainsKey($normalizedEmail)) { throw "Row $($rowNumber): duplicate RecipientEmail: $email" }
    $seenEmails[$normalizedEmail] = $true
    if ([string]::IsNullOrWhiteSpace([string]$row.RECIPIENT_SOURCE)) { throw "Row $($rowNumber): RECIPIENT_SOURCE is required; enter the documented source for this recipient." }
    $complianceReason = [string]$row.COMPLIANCE_REASON_TEXT
    if ([string]::IsNullOrWhiteSpace($complianceReason)) { throw "Row $($rowNumber): COMPLIANCE_REASON_TEXT is required; enter the actual verified source or reason for this recipient." }
    if ($complianceReason -match 'previously expressed interest in LAND-STAR properties|submitted an inquiry about a property|existing business relationship') {
        throw "Row $($rowNumber): replace the broad default compliance text with the verified actual source or reason."
    }
    $preferencesUri = Validate-RecipientLink ([string]$row.PREFERENCES_URL) $normalizedEmail '/preferences.html' $null @('token')
    [void](Validate-RecipientLink ([string]$row.UNSUBSCRIBE_URL) $normalizedEmail '/unsubscribe' $preferencesUri.Authority @('token', 'preferencesToken'))
    foreach ($name in $tokenMatches) {
        $property = $row.PSObject.Properties | Where-Object { $_.Name -ieq $name }
        if ($null -eq $property -or [string]::IsNullOrWhiteSpace([string]$property.Value)) { throw "Row $($rowNumber): missing required template field $name." }
    }
    $htmlBody = $template
    foreach ($property in $row.PSObject.Properties) {
        $name = Normalize-TokenName $property.Name
        $token = '{{' + $name + '}}'
        $replacement = if ($name -ieq 'HIGHLIGHT_1') { Render-Highlight ([string]$property.Value) } else { Html ([string]$property.Value) }
        $htmlBody = $htmlBody.Replace($token, $replacement, [StringComparison]::OrdinalIgnoreCase)
    }
    foreach ($name in $optionalTokens) {
        $property = $row.PSObject.Properties | Where-Object { $_.Name -ieq $name }
        if ($null -eq $property -or [string]::IsNullOrWhiteSpace([string]$property.Value)) {
            $htmlBody = [regex]::Replace($htmlBody, '\{\{' + $name + '\}\}', '', [Text.RegularExpressions.RegexOptions]::IgnoreCase)
        }
    }
    if ([string]::IsNullOrWhiteSpace([string]$row.NEWSLETTER_URL)) {
        $htmlBody = [regex]::Replace($htmlBody, '<td align="right"[^>]*><a href=""[^>]*>Sign up for newsletter</a></td>', '')
    }
    if ([string]::IsNullOrWhiteSpace([string]$row.VIEW_IN_BROWSER_URL)) {
        $htmlBody = [regex]::Replace($htmlBody, '<td align="left"[^>]*><a href=""[^>]*>View this email in your browser</a></td>', '')
        $htmlBody = [regex]::Replace($htmlBody, '<a href=""[^>]*>View this email in your browser</a>', '')
    }
    if ([string]::IsNullOrWhiteSpace([string]$row.ALL_PROPERTIES_URL)) {
        $htmlBody = [regex]::Replace($htmlBody, '<tr><td bgcolor="#ffffff" align="center" style="padding:15px 10px;background-color:#ffffff;">\s*<a href=""[^>]*>View All Commercial Properties</a>\s*</td></tr>', '')
    }
    if ([string]::IsNullOrWhiteSpace([string]$row.DIRECTORY_URL)) {
        $htmlBody = [regex]::Replace($htmlBody, '<tr><td bgcolor="#ffffff" align="center" style="padding:15px 10px;background-color:#ffffff;">\s*<a href=""[^>]*>View Company Directory</a>\s*</td></tr>', '')
    }
    if ([string]::IsNullOrWhiteSpace([string]$row.ALL_PROPERTIES_URL) -or [string]::IsNullOrWhiteSpace([string]$row.DIRECTORY_URL)) {
        $htmlBody = [regex]::Replace($htmlBody, '<tr><td height="10" style="height:10px;line-height:10px;font-size:1px;">&nbsp;</td></tr>', '')
    }
    $left = [regex]::Matches($htmlBody, '\{\{[A-Za-z0-9_]+\}\}') | ForEach-Object Value | Select-Object -Unique
    if ($left) { throw "Unfilled template tokens for $($row.RecipientEmail): $($left -join ', ')" }
    $logo = Join-Path $AssetsFolder 'landstar-logo.png'
    $hero = Join-Path $AssetsFolder 'property-hero.gif'
    if (-not (Test-Path -LiteralPath $hero -PathType Leaf)) { $hero = Join-Path $AssetsFolder 'property-hero.jpg' }
    if (-not (Test-Path -LiteralPath $logo -PathType Leaf)) { throw "Required LAND-STAR logo asset not supplied: $logo. Add the real logo file; do not substitute a recreated mark." }
    if (-not (Test-Path -LiteralPath $hero -PathType Leaf)) { throw "Required property image missing: $hero" }
    $mail = $outlook.CreateItem(0)
    $mail.To = [string]$row.RecipientEmail
    $mail.Subject = "$($row.PropertyAddress) | LAND-STAR Real Estate"
    $mail.HTMLBody = $htmlBody
    [void](Set-CidAttachment $mail $logo 'landstar-logo')
    [void](Set-CidAttachment $mail $hero 'property-hero')
    # Display opens an editable compose window. The script intentionally does not send or save automatically.
    $mail.Display()
}
Write-Host "Opened $($rows.Count) individual unsent Outlook draft(s). The helper never sends or saves automatically."
