param(
    [switch]$Once,
    [switch]$DryRun,
    [ValidateRange(30, 3600)]
    [int]$PollSeconds = 90
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$script:MovieApi = 'https://api.kichole.com/catalog/api/movies'
$script:ShowsApi = 'https://api.kichole.com/inventory/api/shows'
$script:VenuesApi = 'https://api.kichole.com/catalog/api/venues'
$script:StarCineplexOrgId = '0ab00001-0000-0000-0000-000000000001'
$script:MovieSlug = 'avengers-doomsday'
$script:MovieTitle = 'Avengers: Doomsday'
$script:OfficialScheduleUrl = 'https://starcineplex.com/showtimes'
$script:NotifiedByEmail = New-Object 'System.Collections.Generic.HashSet[string]'
$script:NotifiedByTelegram = New-Object 'System.Collections.Generic.HashSet[string]'
$script:OpenedShows = New-Object 'System.Collections.Generic.HashSet[string]'

function Get-BangladeshNow {
    $timeZone = [TimeZoneInfo]::FindSystemTimeZoneById('Bangladesh Standard Time')
    return [TimeZoneInfo]::ConvertTime([DateTimeOffset]::UtcNow, $timeZone)
}

function Get-EligibleShows {
    param(
        [Parameter(Mandatory = $true)]
        [string]$MovieId,
        [Parameter(Mandatory = $true)]
        [object[]]$Shows,
        [Parameter(Mandatory = $true)]
        [DateTime]$Now
    )

    $eligible = @()
    foreach ($show in $Shows) {
        if ($show.movieId -ne $MovieId -or $show.ownerOrgId -ne $script:StarCineplexOrgId) {
            continue
        }

        try {
            $showDate = [DateTime]::ParseExact(
                [string]$show.date,
                'yyyy-MM-dd',
                [Globalization.CultureInfo]::InvariantCulture
            )
            $showTime = [TimeSpan]::Parse(
                [string]$show.time,
                [Globalization.CultureInfo]::InvariantCulture
            )
        }
        catch {
            throw "Star Cineplex returned an invalid date or time for show '$($show.id)'."
        }

        $showStart = $showDate.Date.Add($showTime)
        if ($showStart -le $Now -or
            $showTime -lt [TimeSpan]::FromHours(12) -or
            $show.status -ne 'Selling' -or
            [int]$show.onlineSeats -le 0) {
            continue
        }

        $eligible += [pscustomobject]@{
            Id          = [string]$show.id
            Date        = $showDate
            Time        = $showTime
            VenueId     = [string]$show.venueId
            OnlineSeats = [int]$show.onlineSeats
        }
    }

    return @($eligible | Sort-Object Date, Time, VenueId)
}

function Get-RequiredSetting {
    param([string]$Name)

    $value = [Environment]::GetEnvironmentVariable($Name)
    if ([string]::IsNullOrWhiteSpace($value)) {
        throw "Missing required setting '$Name'. Set it in this PowerShell session; see README.md."
    }

    return $value
}

function Get-NotificationSettings {
    $smtpPort = 587
    if (-not [string]::IsNullOrWhiteSpace($env:DOOMSDAY_SMTP_PORT)) {
        $parsedPort = 0
        if (-not [int]::TryParse($env:DOOMSDAY_SMTP_PORT, [ref]$parsedPort) -or
            $parsedPort -lt 1 -or $parsedPort -gt 65535) {
            throw 'DOOMSDAY_SMTP_PORT must be a valid TCP port.'
        }
        $smtpPort = $parsedPort
    }

    return @{
        EmailTo        = Get-RequiredSetting 'DOOMSDAY_EMAIL_TO'
        EmailFrom      = Get-RequiredSetting 'DOOMSDAY_EMAIL_FROM'
        SmtpServer     = Get-RequiredSetting 'DOOMSDAY_SMTP_SERVER'
        SmtpPort       = $smtpPort
        SmtpUser       = Get-RequiredSetting 'DOOMSDAY_SMTP_USER'
        SmtpPassword   = Get-RequiredSetting 'DOOMSDAY_SMTP_PASSWORD'
        TelegramToken  = Get-RequiredSetting 'DOOMSDAY_TELEGRAM_BOT_TOKEN'
        TelegramChatId = Get-RequiredSetting 'DOOMSDAY_TELEGRAM_CHAT_ID'
    }
}

function Send-EmailAlert {
    param(
        [hashtable]$Settings,
        [string]$Subject,
        [string]$Body
    )

    try {
        $securePassword = ConvertTo-SecureString $Settings.SmtpPassword -AsPlainText -Force
        $credential = New-Object System.Management.Automation.PSCredential(
            $Settings.SmtpUser,
            $securePassword
        )
        Send-MailMessage `
            -SmtpServer $Settings.SmtpServer `
            -Port $Settings.SmtpPort `
            -UseSsl `
            -Credential $credential `
            -From $Settings.EmailFrom `
            -To $Settings.EmailTo `
            -Subject $Subject `
            -Body $Body `
            -Encoding ([Text.Encoding]::UTF8)
        return $true
    }
    catch {
        Write-Warning "Email alert failed: $($_.Exception.Message)"
        return $false
    }
}

function Send-TelegramAlert {
    param(
        [hashtable]$Settings,
        [string]$Text
    )

    try {
        $uri = 'https://api.telegram.org/bot{0}/sendMessage' -f $Settings.TelegramToken
        $payload = @{
            chat_id = $Settings.TelegramChatId
            text    = $Text
        } | ConvertTo-Json -Compress
        $response = Invoke-RestMethod `
            -Uri $uri `
            -Method Post `
            -ContentType 'application/json; charset=utf-8' `
            -Body $payload `
            -TimeoutSec 20
        if (-not $response.ok) {
            Write-Warning 'Telegram API rejected the alert.'
            return $false
        }
        return $true
    }
    catch {
        $message = $_.Exception.Message -replace [regex]::Escape($Settings.TelegramToken), '[redacted]'
        Write-Warning "Telegram alert failed: $message"
        return $false
    }
}

function Format-ShowLine {
    param(
        [object]$Show,
        [hashtable]$VenueNames
    )

    $venueName = $VenueNames[$Show.VenueId]
    if ([string]::IsNullOrWhiteSpace($venueName)) {
        $venueName = 'Star Cineplex venue'
    }
    $timeText = $Show.Time.ToString('hh\:mm')
    $dateText = $Show.Date.ToString('ddd, dd MMM yyyy', [Globalization.CultureInfo]::InvariantCulture)
    $bookingUrl = 'https://starcineplex.com/shows/{0}/seats' -f $Show.Id
    return ("{0} {1} - {2} ({3} online seats)`n{4}" -f $dateText, $timeText, $venueName, $Show.OnlineSeats, $bookingUrl)
}

function Invoke-AvailabilityCheck {
    param(
        [switch]$DryRun,
        [hashtable]$Settings
    )

    $movies = @(Invoke-RestMethod -Uri $script:MovieApi -TimeoutSec 30)
    $movie = $movies | Where-Object {
        $_.slug -eq $script:MovieSlug -and $_.organizerSlug -eq 'star-cineplex'
    } | Select-Object -First 1
    if (-not $movie) {
        Write-Host "$($script:MovieTitle) is not listed in Star Cineplex's public catalogue yet."
        return
    }

    $shows = @(Invoke-RestMethod -Uri $script:ShowsApi -TimeoutSec 30)
    $now = Get-BangladeshNow
    $eligible = @(Get-EligibleShows -MovieId ([string]$movie.id) -Shows $shows -Now $now.DateTime)
    if ($eligible.Count -eq 0) {
        Write-Host "No on-sale $($script:MovieTitle) showtimes at or after 12:00 PM Bangladesh time yet."
        return
    }

    $venueRecords = @(Invoke-RestMethod -Uri $script:VenuesApi -TimeoutSec 30)
    $venueNames = @{}
    foreach ($venue in $venueRecords) {
        if ($venue.ownerOrgId -eq $script:StarCineplexOrgId) {
            $venueNames[[string]$venue.id] = [string]$venue.name.en
        }
    }

    $newForEmail = @($eligible | Where-Object { -not $script:NotifiedByEmail.Contains($_.Id) })
    $newForTelegram = @($eligible | Where-Object { -not $script:NotifiedByTelegram.Contains($_.Id) })
    $subject = '[Doomsday tickets live] Star Cineplex showtimes found'

    if ($DryRun) {
        Write-Host "Found $($eligible.Count) qualifying showtime(s):"
        foreach ($show in $eligible) {
            Write-Host (Format-ShowLine -Show $show -VenueNames $venueNames)
        }
        return
    }

    if ($newForEmail.Count -gt 0) {
        $earliest = $newForEmail[0]
        $emailBody = @(
            "$($script:MovieTitle) tickets are on sale at Star Cineplex.",
            'Shows below start at or after 12:00 PM Bangladesh time. Open a link to continue on the official site; sign-in, seat selection, and payment remain yours.',
            ('Earliest new show: {0} {1}.' -f $earliest.Date.ToString('ddd, dd MMM yyyy'), $earliest.Time.ToString('hh\:mm')),
            '',
            ($newForEmail | ForEach-Object { Format-ShowLine -Show $_ -VenueNames $venueNames }) -join "`n`n",
            '',
            "Full schedule: $($script:OfficialScheduleUrl)"
        ) -join "`n"
        if (Send-EmailAlert -Settings $Settings -Subject $subject -Body $emailBody) {
            foreach ($show in $newForEmail) {
                [void]$script:NotifiedByEmail.Add($show.Id)
            }
        }
    }

    if ($newForTelegram.Count -gt 0) {
        for ($offset = 0; $offset -lt $newForTelegram.Count; $offset += 15) {
            $lastIndex = [Math]::Min($offset + 14, $newForTelegram.Count - 1)
            $telegramShows = @($newForTelegram[$offset..$lastIndex])
            $telegramBody = @(
                "$($script:MovieTitle) tickets are on sale at Star Cineplex.",
                '',
                ($telegramShows | ForEach-Object { Format-ShowLine -Show $_ -VenueNames $venueNames }) -join "`n`n",
                '',
                "Full schedule: $($script:OfficialScheduleUrl)"
            ) -join "`n"
            if (Send-TelegramAlert -Settings $Settings -Text $telegramBody) {
                foreach ($show in $telegramShows) {
                    [void]$script:NotifiedByTelegram.Add($show.Id)
                }
            }
        }
    }

    $firstUnopened = $eligible | Where-Object { -not $script:OpenedShows.Contains($_.Id) } | Select-Object -First 1
    if ($firstUnopened) {
        $bookingUrl = 'https://starcineplex.com/shows/{0}/seats' -f $firstUnopened.Id
        try {
            Start-Process $bookingUrl
            [void]$script:OpenedShows.Add($firstUnopened.Id)
            Write-Host "Opened the earliest qualifying official seat page: $bookingUrl"
        }
        catch {
            Write-Warning "Could not open the official booking page: $($_.Exception.Message)"
        }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    if (-not $DryRun) {
        $notificationSettings = Get-NotificationSettings
    }
    else {
        $notificationSettings = @{}
    }

    do {
        try {
            Invoke-AvailabilityCheck -DryRun:$DryRun -Settings $notificationSettings
        }
        catch {
            Write-Warning "Availability check failed: $($_.Exception.Message)"
        }

        if (-not $Once) {
            Start-Sleep -Seconds $PollSeconds
        }
    } while (-not $Once)
}
