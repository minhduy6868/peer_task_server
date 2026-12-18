# Mo cong 22 cho IP public hien tai, roi in lenh SSH.
# Chay tu may Windows khi doi mang:  .\open-ssh.ps1
$ErrorActionPreference = "Stop"
$Region = "ap-southeast-1"
$InstanceId = "i-010b9ffa79dee3c4f"

$ip = (Invoke-RestMethod -Uri "https://checkip.amazonaws.com" -TimeoutSec 15).Trim()
if ($ip -notmatch '^\d{1,3}(\.\d{1,3}){3}$') {
  throw "Khong lay duoc IP public hop le: $ip"
}
$cidr = "$ip/32"

$meta = aws ec2 describe-instances --region $Region --instance-ids $InstanceId `
  --query "Reservations[0].Instances[0].{Sg:SecurityGroups[0].GroupId,Ip:PublicIpAddress,State:State.Name}" `
  --output json | ConvertFrom-Json
if ($meta.State -ne "running") {
  throw "Instance $($meta.State). Bat may tren AWS truoc khi SSH."
}

$existing = aws ec2 describe-security-groups --region $Region --group-ids $meta.Sg `
  --query "SecurityGroups[0].IpPermissions[?FromPort==``22`` && ToPort==``22``].IpRanges[].CidrIp" `
  --output text
$cidrs = @()
if ($existing -and $existing -ne "None") {
  $cidrs = $existing -split "\s+" | Where-Object { $_ }
}

foreach ($old in $cidrs) {
  if ($old -eq $cidr) { continue }
  aws ec2 revoke-security-group-ingress --region $Region --group-id $meta.Sg `
    --protocol tcp --port 22 --cidr $old | Out-Null
  Write-Host "Da go rule cu $old"
}
if ($cidrs -notcontains $cidr) {
  aws ec2 authorize-security-group-ingress --region $Region --group-id $meta.Sg `
    --ip-permissions "IpProtocol=tcp,FromPort=22,ToPort=22,IpRanges=[{CidrIp=$cidr,Description=SSH from current public IP}]" | Out-Null
  Write-Host "Da mo SSH cho $cidr"
} else {
  Write-Host "SSH da mo cho $cidr"
}

$tfvars = Join-Path $PSScriptRoot "terraform.tfvars"
Set-Content -Path $tfvars -Value "ssh_cidr = `"$cidr`"`r`n" -Encoding ascii

Write-Host ""
Write-Host "ssh -i `"$env:USERPROFILE\.ssh\peertask-ec2`" ec2-user@$($meta.Ip)"
