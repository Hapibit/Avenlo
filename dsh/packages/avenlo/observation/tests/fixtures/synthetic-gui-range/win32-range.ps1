﻿$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class SynthDpi {
  [DllImport("user32.dll")]
  public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

  [DllImport("user32.dll")]
  public static extern bool SetProcessDPIAware();

  public static void EnablePerMonitorV2() {
    try {
      if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
    } catch {}
    try {
      SetProcessDPIAware();
    } catch {}
  }
}
"@

[SynthDpi]::EnablePerMonitorV2()
[System.Windows.Forms.Application]::EnableVisualStyles()

$screens = [System.Windows.Forms.Screen]::AllScreens
$primaryScreen = ($screens | Where-Object { $_.Primary } | Select-Object -First 1)
if ($null -eq $primaryScreen) { $primaryScreen = $screens[0] }
$secondaryScreen = ($screens | Where-Object { -not $_.Primary } | Select-Object -First 1)

$baseTitle = 'Avenlo 合成测试台 - 第3季度财务报表'
$form = New-Object System.Windows.Forms.Form
$form.Name = 'MainSynthForm'
$form.Text = $baseTitle
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point(($primaryScreen.WorkingArea.X + 60), ($primaryScreen.WorkingArea.Y + 60))
$form.ClientSize = New-Object System.Drawing.Size(900, 620)
$form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10.5)

$statusLabel = New-Object System.Windows.Forms.Label
$statusLabel.Name = 'lblStatus'
$statusLabel.Text = '状态：就绪'
$statusLabel.Location = New-Object System.Drawing.Point(16, 14)
$statusLabel.Size = New-Object System.Drawing.Size(540, 24)
$form.Controls.Add($statusLabel)

$titleCounter = 0
$btnConfirm = New-Object System.Windows.Forms.Button
$btnConfirm.Name = 'btnConfirm'
$btnConfirm.Text = '确定'
$btnConfirm.Location = New-Object System.Drawing.Point(16, 48)
$btnConfirm.Size = New-Object System.Drawing.Size(96, 32)
$btnConfirm.Add_Click({
  $script:titleCounter += 1
  $form.Text = "$baseTitle *（已确认 #$($script:titleCounter)）"
  $statusLabel.Text = "状态：已点击确定 #$($script:titleCounter)"
})
$form.Controls.Add($btnConfirm)

$tabIndex = 0
$btnSwitchTab = New-Object System.Windows.Forms.Button
$btnSwitchTab.Name = 'btnSwitchTab'
$btnSwitchTab.Text = '切换标签页'
$btnSwitchTab.Location = New-Object System.Drawing.Point(124, 48)
$btnSwitchTab.Size = New-Object System.Drawing.Size(116, 32)
$btnSwitchTab.Add_Click({
  $script:tabIndex = ($script:tabIndex + 1) % 2
  if ($script:tabIndex -eq 1) {
    $form.Text = 'Avenlo 合成测试台 - 预算审批汇总表 *'
    $statusLabel.Text = '状态：当前标签=预算审批汇总表'
  } else {
    $form.Text = $baseTitle
    $statusLabel.Text = '状态：当前标签=第3季度财务报表'
  }
})
$form.Controls.Add($btnSwitchTab)

$btnOpenModal = New-Object System.Windows.Forms.Button
$btnOpenModal.Name = 'btnOpenModal'
$btnOpenModal.Text = '弹出模态框'
$btnOpenModal.Location = New-Object System.Drawing.Point(252, 48)
$btnOpenModal.Size = New-Object System.Drawing.Size(116, 32)
$btnOpenModal.Add_Click({
  $null = $form.BeginInvoke([Action]{
    $dlg = New-Object System.Windows.Forms.Form
    $dlg.Name = 'ModalConfirmDialog'
    $dlg.Text = '合成模态确认框'
    $dlg.StartPosition = 'CenterParent'
    $dlg.FormBorderStyle = 'FixedDialog'
    $dlg.MinimizeBox = $false
    $dlg.MaximizeBox = $false
    $dlg.ClientSize = New-Object System.Drawing.Size(340, 140)
    $dlgLbl = New-Object System.Windows.Forms.Label
    $dlgLbl.Text = '请确认是否归档第3季度财务报表？'
    $dlgLbl.Location = New-Object System.Drawing.Point(20, 20)
    $dlgLbl.Size = New-Object System.Drawing.Size(300, 26)
    $dlgOk = New-Object System.Windows.Forms.Button
    $dlgOk.Text = '确认提交'
    $dlgOk.Location = New-Object System.Drawing.Point(60, 76)
    $dlgOk.Size = New-Object System.Drawing.Size(96, 32)
    $dlgOk.DialogResult = [System.Windows.Forms.DialogResult]::OK
    $dlgCancel = New-Object System.Windows.Forms.Button
    $dlgCancel.Text = '取消'
    $dlgCancel.Location = New-Object System.Drawing.Point(180, 76)
    $dlgCancel.Size = New-Object System.Drawing.Size(96, 32)
    $dlgCancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
    $dlg.Controls.AddRange(@($dlgLbl, $dlgOk, $dlgCancel))
    $dlg.AcceptButton = $dlgOk
    $dlg.CancelButton = $dlgCancel
    $res = $dlg.ShowDialog($form)
    $statusLabel.Text = "状态：模态框结果=$res"
    $dlg.Dispose()
  })
})
$form.Controls.Add($btnOpenModal)

$lblInput = New-Object System.Windows.Forms.Label
$lblInput.Text = '中文输入：'
$lblInput.Location = New-Object System.Drawing.Point(16, 98)
$lblInput.Size = New-Object System.Drawing.Size(80, 24)
$form.Controls.Add($lblInput)

$txtChinese = New-Object System.Windows.Forms.TextBox
$txtChinese.Name = 'txtChineseInput'
$txtChinese.Location = New-Object System.Drawing.Point(100, 95)
$txtChinese.Size = New-Object System.Drawing.Size(320, 26)
$txtChinese.Text = '初始文档'
$form.Controls.Add($txtChinese)

$lblPwd = New-Object System.Windows.Forms.Label
$lblPwd.Text = '口令字段：'
$lblPwd.Location = New-Object System.Drawing.Point(440, 98)
$lblPwd.Size = New-Object System.Drawing.Size(80, 24)
$form.Controls.Add($lblPwd)

$txtPassword = New-Object System.Windows.Forms.TextBox
$txtPassword.Name = 'txtPassword'
$txtPassword.UseSystemPasswordChar = $true
$txtPassword.Location = New-Object System.Drawing.Point(524, 95)
$txtPassword.Size = New-Object System.Drawing.Size(200, 26)
$txtPassword.Text = 'synthetic-secret-99'
$form.Controls.Add($txtPassword)

$table = New-Object System.Windows.Forms.ListView
$table.Name = 'officeTable'
$table.View = [System.Windows.Forms.View]::Details
$table.FullRowSelect = $true
$table.GridLines = $true
$table.Location = New-Object System.Drawing.Point(16, 136)
$table.Size = New-Object System.Drawing.Size(460, 150)
[void]$table.Columns.Add('科目', 190)
[void]$table.Columns.Add('金额', 130)
[void]$table.Columns.Add('状态', 130)
$rows = @(
  @('研发中心预算', '¥1,280,000', '已审批'),
  @('第3季度财务报表', '¥845,200', '待复核'),
  @('云资源成本', '¥312,000', '已归档')
)
foreach ($r in $rows) {
  $item = New-Object System.Windows.Forms.ListViewItem($r[0])
  [void]$item.SubItems.Add($r[1])
  [void]$item.SubItems.Add($r[2])
  [void]$table.Items.Add($item)
}
$form.Controls.Add($table)

# Icon-only custom canvas region: zero AccessibleName / Text so UIA3 and OCR have no semantic labels here
$canvasPanel = New-Object System.Windows.Forms.Panel
$canvasPanel.Name = 'unlabeledCanvas'
$canvasPanel.AccessibleName = ''
$canvasPanel.Location = New-Object System.Drawing.Point(492, 180)
$canvasPanel.Size = New-Object System.Drawing.Size(220, 106)
$canvasPanel.BackColor = [System.Drawing.Color]::FromArgb(245, 247, 250)
$canvasPanel.BorderStyle = [System.Windows.Forms.BorderStyle]::FixedSingle
$canvasPanel.Add_Paint({
  param($sender, $e)
  $g = $e.Graphics
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $penBlue = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(37, 99, 235), 3)
  $brushTeal = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(13, 148, 136))
  $brushAmber = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(217, 119, 6))
  $brushRose = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(225, 29, 72))

  # Icon 1: gear circle
  $g.DrawEllipse($penBlue, 14, 24, 34, 34)
  $g.DrawEllipse($penBlue, 25, 35, 12, 12)

  # Icon 2: folder silhouette
  $g.FillRectangle($brushAmber, 66, 30, 36, 26)
  $g.FillRectangle($brushAmber, 66, 23, 18, 8)

  # Icon 3: chart bars
  $g.FillRectangle($brushTeal, 120, 44, 8, 16)
  $g.FillRectangle($brushTeal, 132, 32, 8, 28)
  $g.FillRectangle($brushTeal, 144, 22, 8, 38)

  # Icon 4: diamond / star emblem
  $pts = @(
    (New-Object System.Drawing.Point(184, 22)),
    (New-Object System.Drawing.Point(202, 42)),
    (New-Object System.Drawing.Point(184, 62)),
    (New-Object System.Drawing.Point(166, 42))
  )
  $g.FillPolygon($brushRose, $pts)

  $penBlue.Dispose()
  $brushTeal.Dispose()
  $brushAmber.Dispose()
  $brushRose.Dispose()
})
$form.Controls.Add($canvasPanel)

# Deep UIA tree: 24 nested containers + 105 leaf controls (exceeds MaxDepth=14 and MaxElements=90)
$deepHost = New-Object System.Windows.Forms.Panel
$deepHost.Name = 'deepTreeHost'
$deepHost.Location = New-Object System.Drawing.Point(16, 300)
$deepHost.Size = New-Object System.Drawing.Size(856, 300)
$deepHost.AutoScroll = $true
$form.Controls.Add($deepHost)

$leafParent = $deepHost
for ($d = 1; $d -le 24; $d++) {
  $nest = New-Object System.Windows.Forms.Panel
  $nest.Name = "deepLayer_$d"
  $nest.Location = New-Object System.Drawing.Point(2, 2)
  $nest.Size = New-Object System.Drawing.Size((840 - $d * 4), (290 - $d * 2))
  $nest.AutoScroll = $true
  $leafParent.Controls.Add($nest)
  $leafParent = $nest
}

for ($i = 1; $i -le 105; $i++) {
  $col = ($i - 1) % 5
  $row = [Math]::Floor(($i - 1) / 5)
  $nodeBtn = New-Object System.Windows.Forms.Button
  $nodeBtn.Name = ("deepNode_{0:D3}" -f $i)
  $nodeBtn.Text = ("深层节点_{0:D3}" -f $i)
  $nodeBtn.Location = New-Object System.Drawing.Point(($col * 140 + 4), ($row * 28 + 4))
  $nodeBtn.Size = New-Object System.Drawing.Size(132, 24)
  $leafParent.Controls.Add($nodeBtn)
}

# Secondary window placed on secondary monitor when available
$secForm = New-Object System.Windows.Forms.Form
$secForm.Name = 'SecondarySynthForm'
$secForm.Text = 'Avenlo 合成副屏窗口 - 监控面板'
$secForm.StartPosition = 'Manual'
if ($null -ne $secondaryScreen) {
  $secX = $secondaryScreen.WorkingArea.X + 80
  $secY = $secondaryScreen.WorkingArea.Y + 80
} else {
  $secX = $primaryScreen.WorkingArea.X + 980
  $secY = $primaryScreen.WorkingArea.Y + 80
}
$secForm.Location = New-Object System.Drawing.Point($secX, $secY)
$secForm.ClientSize = New-Object System.Drawing.Size(420, 240)
$secForm.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9.5)

$secBtn = New-Object System.Windows.Forms.Button
$secBtn.Name = 'btnSecondaryAction'
$secBtn.Text = '副屏确认'
$secBtn.Location = New-Object System.Drawing.Point(24, 24)
$secBtn.Size = New-Object System.Drawing.Size(120, 34)
$secLbl = New-Object System.Windows.Forms.Label
$secLbl.Name = 'lblSecondaryStatus'
$secLbl.Text = '副屏状态：在线'
$secLbl.Location = New-Object System.Drawing.Point(24, 74)
$secLbl.Size = New-Object System.Drawing.Size(340, 28)
$secBtn.Add_Click({ $secLbl.Text = '副屏状态：已响应' })
$secForm.Controls.AddRange(@($secBtn, $secLbl))

$script:readyEmitted = $false
$form.Add_Shown({
  if ($script:readyEmitted) { return }
  $script:readyEmitted = $true
  $secForm.Show()
  $form.Refresh()
  $secForm.Refresh()

  $screenPayload = @()
  foreach ($s in $screens) {
    $screenPayload += @{
      deviceName = $s.DeviceName
      primary = $s.Primary
      x = $s.Bounds.X
      y = $s.Bounds.Y
      width = $s.Bounds.Width
      height = $s.Bounds.Height
    }
  }

  $canvasScreen = $canvasPanel.PointToScreen([System.Drawing.Point]::new(0, 0))
  $confirmScreen = $btnConfirm.PointToScreen([System.Drawing.Point]::new(0, 0))

  $payload = @{
    ready = $true
    kind = 'win32'
    pid = $PID
    primaryHwnd = [string]$form.Handle.ToInt64()
    secondaryHwnd = [string]$secForm.Handle.ToInt64()
    primaryTitle = $form.Text
    secondaryTitle = $secForm.Text
    displayCount = $screens.Length
    hasSecondaryDisplay = ($null -ne $secondaryScreen)
    screens = $screenPayload
    primaryBounds = @{
      x = $form.Bounds.X
      y = $form.Bounds.Y
      width = $form.Bounds.Width
      height = $form.Bounds.Height
    }
    secondaryBounds = @{
      x = $secForm.Bounds.X
      y = $secForm.Bounds.Y
      width = $secForm.Bounds.Width
      height = $secForm.Bounds.Height
    }
    canvasBounds = @{
      x = $canvasScreen.X
      y = $canvasScreen.Y
      width = $canvasPanel.Width
      height = $canvasPanel.Height
    }
    confirmBounds = @{
      x = $confirmScreen.X
      y = $confirmScreen.Y
      width = $btnConfirm.Width
      height = $btnConfirm.Height
    }
    deepDepth = 24
    deepLeafCount = 105
  } | ConvertTo-Json -Compress -Depth 5

  [Console]::Out.WriteLine($payload)
  [Console]::Out.Flush()
})

[System.Windows.Forms.Application]::Run($form)
