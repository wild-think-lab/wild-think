$ErrorActionPreference='Stop'
$posts='D:\wild-think\src\content\posts'
$learn='D:\wild-think\src\content\learn'

# 抓课程 frontmatter 基线（title/module/summary/minutes）
$rows=@()
foreach($f in Get-ChildItem -LiteralPath $learn -Recurse -Filter *.md -File){
  $raw=[System.IO.File]::ReadAllText($f.FullName)
  $fm=[regex]::Match($raw,'(?s)^---\n(.*?)\n---').Groups[1].Value
  $rows+=[pscustomobject]@{
    Rel=$f.FullName.Substring($learn.Length+1)
    Title=[regex]::Match($fm,'(?m)^title:\s*(.*)$').Groups[1].Value.Trim()
    Module=[regex]::Match($fm,'(?m)^module:\s*(.*)$').Groups[1].Value.Trim()
    Summary=[regex]::Match($fm,'(?m)^summary:\s*(.*)$').Groups[1].Value.Trim()
    Minutes=[regex]::Match($fm,'(?m)^minutes:\s*(.*)$').Groups[1].Value.Trim()
  }
}
$rows | Export-Csv -LiteralPath 'D:\wild-think\.base-fm-learn.csv' -NoTypeInformation -Encoding UTF8
"课程基线: $($rows.Count) 章"
