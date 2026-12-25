param([int]$IntervalMs = 0)

# ASCII-only on purpose: PowerShell 5.1 reads a BOM-less .ps1 as ANSI and
# Chinese literals would turn into garbage. Regexes use \uXXXX escapes.
#
# Finds the WeChat mini-program top-level window (Chrome_WidgetWin_* owned by
# WeChatAppEx*), reads the episode label ("\u7b2cN\u96c6") and the drama title
# right above it, and prints one JSON line per poll.
#
# No fixed interval: while a drama page is on screen the loop reads again
# immediately, so a swipe shows up in the very next scan. To keep that cheap,
# windows are found with plain Win32 calls (EnumWindows), process names are
# cached, element properties come through one UIA cache request, and the
# expensive full-tree fallback scan runs at most once a second.
#
# The mini-program keeps neighbouring pages mounted: several copies of the same
# page sit side by side, mostly outside the window rect. Only elements inside
# the window are what the user actually sees, so those win.

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

# Walking root children through UIA costs a COM round trip per window. Plain
# Win32 enumeration is far cheaper, so find the handles first, then wrap only
# the few matching windows as UIA elements.
Add-Type -ErrorAction Stop -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class WinEnum {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr p);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    public static List<IntPtr> Visible() {
        List<IntPtr> res = new List<IntPtr>();
        EnumWindows(delegate(IntPtr h, IntPtr p) {
            if (IsWindowVisible(h)) res.Add(h);
            return true;
        }, IntPtr.Zero);
        return res;
    }
    public static string ClassOf(IntPtr h) {
        StringBuilder sb = new StringBuilder(256);
        GetClassName(h, sb, sb.Capacity);
        return sb.ToString();
    }
    public static string TitleOf(IntPtr h) {
        StringBuilder sb = new StringBuilder(512);
        GetWindowText(h, sb, sb.Capacity);
        return sb.ToString();
    }
}
'@

$epRe = '^\u7b2c\s*(\d+)\s*\u96c6(?:\s*(?:[\(\[\uff08\u3010]?(?:\u5b8c|\u5927\u7ed3\u5c40|\u5168\u5267\u7ec8|\u7ec8|\u514d\u8d39|\u8bd5\u770b|\u5168)[\)\]\uff09\u3011]?|[/\uff0f]\s*\d+(?:\s*\u96c6)?))?$'
$hotRe = '^\u70ed\u8bc4$'
$noiseTitleRe = '(?:^\d+$|^\d{1,4}\s*[-/]\s*\d{1,4}$|(?:^|[\s\u00b7\u2022|/-])(?:\u5df2|\u4e0a\u6b21)?(?:\u89c2\u770b|\u770b\u5230)(?:\u81f3|\u5230)?\s*\u7b2c?\s*\d+\s*\u96c6|^(?:\u5168|\u5171)\s*\d+\s*\u96c6|^\d+\s*\u96c6\u5168$|^\u66f4\u65b0\u81f3\s*\u7b2c?\s*\d+\s*\u96c6|^(?:\u9009\u96c6|\u76ee\u5f55|\u7b80\u4ecb|\u70ed\u8bc4|\u8ffd\u5267|\u6536\u85cf|\u5206\u4eab|\u70b9\u8d5e|\u8bc4\u8bba|\u7ee7\u7eed\u89c2\u770b|\u514d\u8d39\u89c2\u770b|\u7acb\u5373\u89c2\u770b)$)'
$totalRe1 = '(?:\u5168|\u5171)\s*(\d+)\s*\u96c6'
$totalRe2 = '(\d+)\s*\u96c6\u5168'
$totalRe3 = '\u66f4\u65b0\u81f3\s*(\d+)\s*\u96c6'
$totalRe4 = '\u7b2c\s*\d+\s*\u96c6\s*[/\uff0f]\s*(\d+)'
$rangeRe = '^(\d{1,3})\s*-\s*(\d{1,3})$'
$textCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)

# One FindAllBuildCache pulls names and rects in a single cross-process call.
# If this UIA client does not support it, fall back to per-element reads.
$script:useCache = $true
$script:cacheReq = $null
try {
    $cr = New-Object System.Windows.Automation.CacheRequest
    $cr.TreeFilter = [System.Windows.Automation.Condition]::TrueCondition
    $cr.TreeScope = [System.Windows.Automation.TreeScope]::Descendants
    [void]$cr.Add([System.Windows.Automation.AutomationElement]::NameProperty)
    [void]$cr.Add([System.Windows.Automation.AutomationElement]::BoundingRectangleProperty)
    $script:cacheReq = $cr
} catch { $script:useCache = $false }

$script:procNames = @{}
$script:lastFallbackAt = 0

function Get-TextItems($win, $cond, $box, [bool]$cached) {
    $items = New-Object System.Collections.ArrayList
    $all = $null
    if ($cached) {
        try {
            $all = $win.FindAllBuildCache([System.Windows.Automation.TreeScope]::Descendants, $cond, $script:cacheReq)
        } catch {
            $script:useCache = $false
            $all = $null
            $cached = $false
        }
    }
    if (-not $all) {
        $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
    }
    foreach ($el in $all) {
        try {
            if ($cached) { $n = $el.Cached.Name; $r = $el.Cached.BoundingRectangle }
            else { $n = $el.Current.Name; $r = $el.Current.BoundingRectangle }
            if (-not $n) { continue }
            $n = $n.Trim()
            if (-not $n) { continue }
            if ($n.Length -gt 60) { continue }
            if ([double]::IsNaN($r.X) -or [double]::IsNaN($r.Y)) { continue }
            if ($r.Width -le 0 -or $r.Height -le 0) { continue }
            $inside = ($r.X -ge ($box.x - 4)) -and ($r.Y -ge ($box.y - 4)) -and
                      (($r.X + $r.Width) -le ($box.x + $box.w + 4)) -and
                      (($r.Y + $r.Height) -le ($box.y + $box.h + 4))
            [void]$items.Add([pscustomobject]@{
                text = $n; x = [double]$r.X; y = [double]$r.Y
                h = [double]$r.Height; inside = [bool]$inside
            })
        } catch {}
    }
    return ,$items
}

function Get-DramaTitle($win, [bool]$allowFallback) {
    $wr = $win.Current.BoundingRectangle
    $box = @{ x = [double]$wr.X; y = [double]$wr.Y; w = [double]$wr.Width; h = [double]$wr.Height }
    $cx = $box.x + ($box.w / 2)
    # Text elements are a small share of the tree and scan fast; fall back to
    # a full scan in case this page's labels are not exposed as Text.
    $conds = @($textCond)
    if ($allowFallback) { $conds += [System.Windows.Automation.Condition]::TrueCondition }
    foreach ($cond in $conds) {
        $cached = $script:useCache -and ($cond -eq $textCond)
        $items = Get-TextItems $win $cond $box $cached
        $eps = New-Object System.Collections.ArrayList
        foreach ($it in $items) {
            if ($it.text -match $epRe) { [void]$eps.Add($it) }
        }
        if ($eps.Count -eq 0) { continue }

        # Prefer episode labels the user can actually see; if the page is mid
        # swipe and nothing is fully inside, take the one nearest the centre.
        $visible = @($eps | Where-Object { $_.inside })
        if ($visible.Count -eq 0) {
            $visible = @($eps | Sort-Object { [Math]::Abs($_.x - $cx) } | Select-Object -First 1)
        }

        $bestPair = $null
        $bestGap = 0
        foreach ($ep in $visible) {
            $best = $null
            foreach ($it in $items) {
                if ($it.text -match $epRe) { continue }
                if ($it.text -match $hotRe) { continue }
                if ($it.text -match $noiseTitleRe) { continue }
                if ($it.text.Length -lt 2) { continue }
                if ($it.h -lt 14) { continue }
                if (-not $it.inside) { continue }
                if ($it.y -ge $ep.y) { continue }
                if ($it.y -le ($ep.y - 85)) { continue }
                if ([Math]::Abs($it.x - $ep.x) -ge 60) { continue }
                if (-not $best -or $it.y -gt $best.y) { $best = $it }
            }
            if (-not $best) { continue }
            $gap = $ep.y - $best.y
            # Closest title above wins: neighbouring pages and the episode grid
            # sit further away than the header title.
            if (-not $bestPair -or $gap -lt $bestGap) {
                $bestPair = @{ drama = $best.text; episode = $ep.text }
                $bestGap = $gap
            }
        }
        if (-not $bestPair) { continue }
        $m = [regex]::Match($bestPair.episode, $epRe)
        $num = 0
        if ($m.Success) { $num = [int]$m.Groups[1].Value }
        $epLabel = if ($num -gt 0) { ([string][char]0x7b2c + $num + [string][char]0x96c6) } else { $bestPair.episode }
        $totalEps = 0
        $rangeMax = 0
        foreach ($it in $items) {
            if (-not $it.inside) { continue }
            $tx = $it.text
            foreach ($re in @($totalRe1, $totalRe2, $totalRe3, $totalRe4)) {
                $tm = [regex]::Match($tx, $re)
                if ($tm.Success) {
                    $tv = [int]$tm.Groups[1].Value
                    if ($tv -gt $totalEps -and $tv -le 1000) { $totalEps = $tv }
                }
            }
            $rm = [regex]::Match($tx, $rangeRe)
            if ($rm.Success) {
                $r1 = [int]$rm.Groups[1].Value
                $r2 = [int]$rm.Groups[2].Value
                if ($r1 -ge 1 -and $r2 -gt $r1 -and $r2 -le 1000 -and $r2 -gt $rangeMax) { $rangeMax = $r2 }
            }
        }
        if ($totalEps -le 0 -and $rangeMax -ge $num) { $totalEps = $rangeMax }
        return [ordered]@{ drama = $bestPair.drama; episode = $epLabel; ep = $num; totalEps = $totalEps }
    }
    return $null
}

function Get-WeChatWindows {
    $list = New-Object System.Collections.ArrayList
    try {
        foreach ($h in [WinEnum]::Visible()) {
            try {
                if ([WinEnum]::ClassOf($h) -notlike 'Chrome_WidgetWin*') { continue }
                if (-not [WinEnum]::TitleOf($h)) { continue }
                $procId = 0
                [void][WinEnum]::GetWindowThreadProcessId($h, [ref]$procId)
                if ($procId -le 0) { continue }
                $pname = $script:procNames[$procId]
                if (-not $pname) {
                    try { $pname = (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch { $pname = '' }
                    $script:procNames[$procId] = $pname
                }
                if ($pname -notlike 'WeChatAppEx*') { continue }
                $el = [System.Windows.Automation.AutomationElement]::FromHandle($h)
                if (-not $el) { continue }
                [void]$list.Add($el)
            } catch {}
        }
    } catch {}
    return ,$list
}

while ($true) {
    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $found = $null
    $wins = @()
    try {
        # Full-tree fallback is expensive; once a second is plenty.
        $allowFallback = ($nowMs - $script:lastFallbackAt) -ge 1000
        if ($allowFallback) { $script:lastFallbackAt = $nowMs }
        $wins = Get-WeChatWindows
        foreach ($w in $wins) {
            try {
                $wname = $w.Current.Name
                if (-not $wname) { continue }
                $got = Get-DramaTitle $w $allowFallback
                if ($got) {
                    $got.window = $wname
                    $got.pid = $w.Current.ProcessId
                    $found = $got
                    break
                }
            } catch {}
        }
    } catch {}
    if ($found) { $found.ts = $nowMs }
    $line = if ($found) { ($found | ConvertTo-Json -Compress) } else { '{"drama":null}' }
    # Emit every round: callers judge "did the window refresh after this
    # capture?" by the newest sample time, so silence would stall them.
    [Console]::Out.WriteLine($line)
    [Console]::Out.Flush()
    # No fixed interval while a drama page is readable: scan again right away.
    # Back off when there is nothing to read, or an idle loop would spin a core.
    if ($IntervalMs -gt 0) {
        Start-Sleep -Milliseconds $IntervalMs
    } elseif (-not $found) {
        if ($wins.Count -gt 0) { Start-Sleep -Milliseconds 100 }
        else { Start-Sleep -Milliseconds 200 }
    }
}
