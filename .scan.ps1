$ErrorActionPreference='Stop'
$posts='D:\wild-think\src\content\posts'
$learn='D:\wild-think\src\content\learn'

function M($p){
  $raw=[System.IO.File]::ReadAllText($p)
  $fm=[regex]::Match($raw,'(?s)^---\n(.*?)\n---')
  $b=$raw.Substring($fm.Length)
  $nw=($b -replace '\s','').Length
  $h=[regex]::Matches($b,'(?m)^###\s+(.+)$') | ForEach-Object { $_.Groups[1].Value.Trim() }
  $sec=@($h | Where-Object { $_ -notlike '起因*' -and $_ -notlike '目标*' -and $_ -notlike '本章要点*' }).Count
  $hasPts=($h -contains '本章要点')
  $pts=0
  if($hasPts){ $tail=$b.Substring($b.IndexOf('### 本章要点')); $pts=([regex]::Matches($tail,'(?m)^-\s+')).Count }
  $lines=$b -split "`n"; $t3=0
  for($i=0;$i -lt $lines.Count;$i++){
    if($lines[$i] -match '^\s*\|' -and $i+1 -lt $lines.Count -and $lines[$i+1] -match '^\s*\|[\s:\-\|]+\|\s*$'){
      $c=($lines[$i].Trim().Trim('|') -split '\|').Count
      $n=0;$j=$i+2
      while($j -lt $lines.Count -and $lines[$j] -match '^\s*\|'){$n++;$j++}
      if($c -eq 3 -and $n -ge 4){$t3++}
      $i=$j-1
    }
  }
  [pscustomobject]@{
    NW=$nw; Sec=$sec; Pts=$pts; HasPts=$hasPts; Tbl3=$t3
    Codes=([regex]::Matches($b,'(?m)^```')).Count/2
    Title=[regex]::Match($raw,'(?m)^title:\s*(.*)$').Groups[1].Value.Trim()
    Date=[regex]::Match($raw,'(?m)^date:\s*(.*)$').Groups[1].Value.Trim()
    Desc=[regex]::Match($raw,'(?m)^description:\s*(.*)$').Groups[1].Value.Trim()
    Tags=[regex]::Match($raw,'(?m)^tags:\s*(.*)$').Groups[1].Value.Trim()
  }
}

$rows=@()
foreach($f in Get-ChildItem -LiteralPath $posts -Recurse -Filter *.md -File){
  $rel=$f.FullName.Substring($posts.Length+1)
  $m=M $f.FullName
  $rows+=[pscustomobject]@{Rel=$rel;NW=$m.NW;Sec=$m.Sec;Pts=$m.Pts;HasPts=$m.HasPts;Tbl3=$m.Tbl3;Codes=$m.Codes;Title=$m.Title;Date=$m.Date;Desc=$m.Desc;Tags=$m.Tags}
}
$rows | Export-Csv -LiteralPath 'D:\wild-think\.scan-posts.csv' -NoTypeInformation -Encoding UTF8

$lrows=@()
foreach($f in Get-ChildItem -LiteralPath $learn -Recurse -Filter *.md -File){
  $rel=$f.FullName.Substring($learn.Length+1)
  $raw=[System.IO.File]::ReadAllText($f.FullName)
  $fm=[regex]::Match($raw,'(?s)^---\n(.*?)\n---')
  $b=$raw.Substring($fm.Length)
  $lrows+=[pscustomobject]@{
    Rel=$rel; NW=($b -replace '\s','').Length
    Five=([regex]::Matches($b,'(?m)^##\s+[\u4e00-\u9fa5]+、')).Count
    Codes=([regex]::Matches($b,'(?m)^```')).Count/2
    Title=[regex]::Match($raw,'(?m)^title:\s*(.*)$').Groups[1].Value.Trim()
    Module=[regex]::Match($raw,'(?m)^module:\s*(.*)$').Groups[1].Value.Trim()
  }
}
$lrows | Export-Csv -LiteralPath 'D:\wild-think\.scan-learn.csv' -NoTypeInformation -Encoding UTF8

"posts: $($rows.Count) 篇"
"  <1800: " + ($rows | Where-Object {$_.NW -lt 1800}).Count
"  <2300: " + ($rows | Where-Object {$_.NW -lt 2300}).Count
"  <2600: " + ($rows | Where-Object {$_.NW -lt 2600}).Count
"  <3200: " + ($rows | Where-Object {$_.NW -lt 3200}).Count
"  >=5200: " + ($rows | Where-Object {$_.NW -ge 5200}).Count
"  无本章要点: " + ($rows | Where-Object {-not $_.HasPts}).Count
"  无三列表(>=4行): " + ($rows | Where-Object {$_.Tbl3 -eq 0}).Count
"  小节<6: " + ($rows | Where-Object {$_.Sec -lt 6}).Count
"learn: $($lrows.Count) 章"
"  <2000: " + ($lrows | Where-Object {$_.NW -lt 2000}).Count
"  <3000: " + ($lrows | Where-Object {$_.NW -lt 3000}).Count
"  五段不足: " + ($lrows | Where-Object {$_.Five -lt 5}).Count
