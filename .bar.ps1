param(
  [string[]]$Posts = @(),
  [string[]]$Chapters = @()
)
$ErrorActionPreference='Stop'
$proot='D:\wild-think\src\content\posts'
$lroot='D:\wild-think\src\content\learn'
$pbase=@{}; Import-Csv -LiteralPath 'D:\wild-think\.scan-posts.csv' | ForEach-Object { $pbase[$_.Rel]=$_ }
$lbase=@{}; Import-Csv -LiteralPath 'D:\wild-think\.base-fm-learn.csv' | ForEach-Object { $lbase[$_.Rel]=$_ }
$words='排障 运维 安全 网络 Kubernetes 性能 架构 Linux 工程化 监控 数据库 存储 工具 实验 后端 SRE Windows 虚拟化 AI DevOps 面试 自动化 Go 前端 日志 Shell 备份 高可用 流程 路由交换 认证 MySQL CI/CD 部署 入门 磁盘 加固 可观测 GPU 命令行 权限 云原生 API HTTP Prometheus 并发 合规 缓存 选型 域控 协作 Nginx PostgreSQL TLS 审计 DNS 大数据 调度 配置管理 容量 容器 职业 Redis SSH 成本 发布 告警 消息队列 应急 主从复制 Git 对象存储 迁移 求职 ELK KVM VPN 大模型 分布式 构建 镜像 索引 向量库 项目管理 写作 Ceph NFS Proxmox 内核 容灾 数据仓库 网关 云计算 值班 Kafka 混沌工程 推理 Web安全 变更管理 服务网格 负载均衡 链路追踪 入侵排查 邮件 复盘 无线 IaC Python SLO 时间同步 抓包' -split '\s+'

function Basic($p){
  $raw=[System.IO.File]::ReadAllText($p)
  $bom=([System.IO.File]::ReadAllBytes($p) | Select-Object -First 3) -join ','
  $isBom = ($bom -eq '239,187,191')
  $crlf=$raw.Contains("`r`n")
  $fm=[regex]::Match($raw,'(?s)^\uFEFF?---\r?\n(.*?)\r?\n---')
  $fmText=$fm.Groups[1].Value
  $b=$raw.Substring($fm.Length)
  [pscustomobject]@{Raw=$raw;Fm=$fmText;Body=$b;NW=($b -replace '\s','').Length;BOM=$isBom;CRLF=$crlf}
}

function Tables($b){
  $lines=$b -split "`r?`n"; $res=@()
  for($i=0;$i -lt $lines.Count;$i++){
    if($lines[$i] -match '^\s*\|' -and $i+1 -lt $lines.Count -and $lines[$i+1] -match '^\s*\|[\s:\-\|]+\|\s*$'){
      $c=($lines[$i].Trim().Trim('|') -split '\|').Count
      $n=0;$j=$i+2
      while($j -lt $lines.Count -and $lines[$j] -match '^\s*\|'){$n++;$j++}
      $res+=[pscustomobject]@{Cols=$c;Rows=$n;Line=$i+1}
      $i=$j-1
    }
  }
  $res
}

$fail=@()
if($Posts.Count -gt 0){
  "=== 文章 ==="
  $out=@()
  foreach($rel in $Posts){
    $p=Join-Path $proot $rel
    if(-not (Test-Path -LiteralPath $p)){ $fail+="$rel MISSING"; continue }
    $x=Basic $p
    $h=[regex]::Matches($x.Body,'(?m)^###\s+(.+)$') | ForEach-Object { $_.Groups[1].Value.Trim() }
    $first=if($h.Count){$h[0]}else{''}
    $mid=@($h | Where-Object { $_ -notlike '起因*' -and $_ -notlike '目标*' -and $_ -notlike '本章要点*' }).Count
    $tot=$h.Count
    $pts=0; if($h -contains '本章要点'){ $pts=([regex]::Matches($x.Body.Substring($x.Body.IndexOf('### 本章要点')),'(?m)^-\s+')).Count }
    $cause=''
    if($first){ $m=[regex]::Match($x.Body,'(?ms)^###\s+'+[regex]::Escape($first)+'\s*\n(.*?)(?=\n###|\z)'); $cause=(($m.Groups[1].Value) -replace '\s','').Length }
    $tb=Tables $x.Body
    $t3=@($tb | Where-Object { $_.Cols -eq 3 -and $_.Rows -ge 4 }).Count
    $badT=@($tb | Where-Object { $_.Cols -ne 3 -or $_.Rows -lt 3 }).Count
    $codes=([regex]::Matches($x.Body,'(?m)^```')).Count/2
    $desc=[regex]::Match($x.Fm,'(?m)^description:\s*(.*)$').Groups[1].Value.Trim()
    $title=[regex]::Match($x.Fm,'(?m)^title:\s*(.*)$').Groups[1].Value.Trim()
    $date=[regex]::Match($x.Fm,'(?m)^date:\s*(.*)$').Groups[1].Value.Trim()
    $tags=[regex]::Match($x.Fm,'(?m)^tags:\s*(.*)$').Groups[1].Value.Trim()
    $bs=$pbase[$rel]
    $tagItems=$tags.Trim('[',']') -split ',' | ForEach-Object { $_.Trim() }
    $tagOk=(@($tagItems).Count -eq 3) -and (@($tagItems | Where-Object { $words -notcontains $_ }).Count -eq 0)
    $fmOk=$true
    if($bs){ $fmOk = ($title -eq $bs.Title -and $date -eq $bs.Date -and $tags -eq $bs.Tags) }
    $out+=[pscustomobject]@{Rel=$rel;NW=$x.NW;Tot=$tot;Mid=$mid;CauseLen=$cause;Pts=$pts;T3=$t3;BadT=$badT;Codes=$codes;Desc=$desc.Length;FmOk=$fmOk;TagOk=$tagOk;BOM=$x.BOM;CRLF=$x.CRLF}
    $bad=@()
    if($x.NW -lt 3200 -or $x.NW -gt 5200){ $bad+="NW=$($x.NW)" }
    if($tot -lt 6 -or $tot -gt 8){ $bad+="secTotal=$tot" }
    if($mid -lt 4 -or $mid -gt 6){ $bad+="mid=$mid" }
    if($first -notlike '起因：*'){ $bad+="first=[$first]" }
    if($cause -lt 120 -or $cause -gt 200){ $bad+="causeLen=$cause" }
    if($pts -lt 5 -or $pts -gt 6){ $bad+="pts=$pts" }
    if($t3 -lt 1){ $bad+="noT3" }
    if($badT -gt 0){ $bad+="badT=$badT" }
    if($codes -lt 2){ $bad+="codes=$codes" }
    if($desc.Length -lt 48 -or $desc.Length -gt 56){ $bad+="desc=$($desc.Length)" }
    if(-not $fmOk){ $bad+="FM_CHANGED" }
    if(-not $tagOk){ $bad+="tags=[$tags]" }
    if($x.BOM){ $bad+="BOM" }
    if($x.CRLF){ $bad+="CRLF" }
    if($bad.Count){ $fail+="$rel :: " + ($bad -join ' ') }
  }
  $out | Format-Table Rel,NW,Tot,Mid,CauseLen,Pts,T3,BadT,Codes,Desc,FmOk,TagOk,CRLF -AutoSize | Out-String -Width 220
}

if($Chapters.Count -gt 0){
  "=== 章节 ==="
  $out=@()
  foreach($rel in $Chapters){
    $p=Join-Path $lroot $rel
    if(-not (Test-Path -LiteralPath $p)){ $fail+="$rel MISSING"; continue }
    $x=Basic $p
    $hs=[regex]::Matches($x.Body,'(?m)^##\s+(.+)$') | ForEach-Object { $_.Groups[1].Value.Trim() }
    $h1=if($hs.Count -gt 0){$hs[0]}else{''}
    $h2=if($hs.Count -gt 1){$hs[1]}else{''}
    $h3=if($hs.Count -gt 2){$hs[2]}else{''}
    $h4=if($hs.Count -gt 3){$hs[3]}else{''}
    $h5=if($hs.Count -gt 4){$hs[4]}else{''}
    $tb=Tables $x.Body
    $rowsMax=($tb | Measure-Object Rows -Maximum).Maximum
    $pit=([regex]::Matches($x.Body,'现象')).Count
    $causeN=([regex]::Matches($x.Body,'原因')).Count
    $avoid=([regex]::Matches($x.Body,'怎么避免')).Count
    $chk=([regex]::Matches($x.Body,'\[ \]')).Count
    $codes=([regex]::Matches($x.Body,'(?m)^```')).Count/2
    $fm=$x.Fm
    $title=[regex]::Match($fm,'(?m)^title:\s*(.*)$').Groups[1].Value.Trim()
    $module=[regex]::Match($fm,'(?m)^module:\s*(.*)$').Groups[1].Value.Trim()
    $summary=[regex]::Match($fm,'(?m)^summary:\s*(.*)$').Groups[1].Value.Trim()
    $minutes=[regex]::Match($fm,'(?m)^minutes:\s*(.*)$').Groups[1].Value.Trim()
    $bs=$lbase[$rel]
    $fmOk=$true
    if($bs){ $fmOk = ($title -eq $bs.Title -and $module -eq $bs.Module -and $summary -eq $bs.Summary -and $minutes -eq $bs.Minutes) }
    $out+=[pscustomobject]@{Rel=$rel;NW=$x.NW;H1=$h1;H2=$h2;Rows=$rowsMax;Pit=$pit;Avoid=$avoid;Chk=$chk;Codes=$codes;FmOk=$fmOk;CRLF=$x.CRLF}
    $bad=@()
    if($x.NW -lt 3000 -or $x.NW -gt 5000){ $bad+="NW=$($x.NW)" }
    if($h1 -ne '一、先弄懂它是什么'){ $bad+="H1=[$h1]" }
    if($h2 -notlike '二、动手*'){ $bad+="H2=[$h2]" }
    if($h3 -ne '三、判据表'){ $bad+="H3=[$h3]" }
    if($h4 -ne '四、五个坑'){ $bad+="H4=[$h4]" }
    if($h5 -ne '五、检查清单'){ $bad+="H5=[$h5]" }
    if($rowsMax -lt 6){ $bad+="tblRows=$rowsMax" }
    if($pit -lt 5 -or $avoid -lt 5){ $bad+="fivePit=$pit/$avoid" }
    if($chk -lt 8){ $bad+="chk=$chk" }
    if($codes -lt 1){ $bad+="codes=$codes" }
    if(-not $fmOk){ $bad+="FM_CHANGED" }
    if($x.BOM){ $bad+="BOM" }
    if($x.CRLF){ $bad+="CRLF" }
    if($bad.Count){ $fail+="$rel :: " + ($bad -join ' ') }
  }
  $out | Format-Table Rel,NW,H2,Rows,Pit,Avoid,Chk,Codes,FmOk,CRLF -AutoSize | Out-String -Width 220
}

"=== 不合格 $($fail.Count) 项 ==="
$fail | ForEach-Object { "  $_" }
