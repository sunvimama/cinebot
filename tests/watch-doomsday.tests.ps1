. "$PSScriptRoot\..\watch-doomsday.ps1"

$tomorrow = (Get-BangladeshNow).Date.AddDays(1)
$now = $tomorrow.AddHours(11)
$movieId = 'movie-test'
$shows = @(
    [pscustomobject]@{
        id = 'noon'
        movieId = $movieId
        ownerOrgId = $script:StarCineplexOrgId
        date = $tomorrow.ToString('yyyy-MM-dd')
        time = '12:00'
        status = 'Selling'
        onlineSeats = 4
        venueId = 'venue'
    },
    [pscustomobject]@{
        id = 'morning'
        movieId = $movieId
        ownerOrgId = $script:StarCineplexOrgId
        date = $tomorrow.ToString('yyyy-MM-dd')
        time = '11:59'
        status = 'Selling'
        onlineSeats = 4
        venueId = 'venue'
    },
    [pscustomobject]@{
        id = 'sold-out'
        movieId = $movieId
        ownerOrgId = $script:StarCineplexOrgId
        date = $tomorrow.ToString('yyyy-MM-dd')
        time = '12:30'
        status = 'Selling'
        onlineSeats = 0
        venueId = 'venue'
    },
    [pscustomobject]@{
        id = 'not-selling'
        movieId = $movieId
        ownerOrgId = $script:StarCineplexOrgId
        date = $tomorrow.ToString('yyyy-MM-dd')
        time = '13:00'
        status = 'Closed'
        onlineSeats = 3
        venueId = 'venue'
    },
    [pscustomobject]@{
        id = 'other-org'
        movieId = $movieId
        ownerOrgId = 'another-org'
        date = $tomorrow.ToString('yyyy-MM-dd')
        time = '14:00'
        status = 'Selling'
        onlineSeats = 3
        venueId = 'venue'
    }
)

$eligible = @(Get-EligibleShows -MovieId $movieId -Shows $shows -Now $now)
if ($eligible.Count -ne 1 -or $eligible[0].Id -ne 'noon') {
    throw "Expected only the 12:00 PM Star Cineplex on-sale show, got $($eligible.Count)."
}

$pastShow = $shows[0].PSObject.Copy()
$pastShow.date = $tomorrow.AddDays(-1).ToString('yyyy-MM-dd')
$notYet = @(Get-EligibleShows -MovieId $movieId -Shows @($pastShow) -Now $now)
if ($notYet.Count -ne 0) {
    throw 'Past show dates must not be eligible.'
}

$pastToday = $shows[0].PSObject.Copy()
$pastToday.date = $tomorrow.ToString('yyyy-MM-dd')
$pastToday.time = '12:30'
$alreadyStarted = @(Get-EligibleShows -MovieId $movieId -Shows @($pastToday) -Now $tomorrow.AddHours(13))
if ($alreadyStarted.Count -ne 0) {
    throw 'Showtimes that have already started must not be eligible.'
}

Write-Host 'All watcher filtering tests passed.'
