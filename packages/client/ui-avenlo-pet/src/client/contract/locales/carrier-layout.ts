/** Quick-menu and narrow-viewport collapse copy for the in-page Web pet carrier. */

export const carrierLayoutZh = {
  webMenuLabel: '桌宠快捷菜单',
  webMenuChat: '聊一句',
  webMenuFeed: '喂食',
  webMenuActions: '全部动作',
  webMenuResetPos: '回到默认位置',
  webMenuClickSoundOn: '开启点击音效',
  webMenuClickSoundOff: '关闭点击音效',
  webMenuHide: '隐藏桌宠',
  webExpandPet: '展开桌宠',
  webCollapsePet: '收起桌宠',
} as const

export const carrierLayoutEn: Record<keyof typeof carrierLayoutZh, string> = {
  webMenuLabel: 'Pet quick menu',
  webMenuChat: 'Quick chat',
  webMenuFeed: 'Feed',
  webMenuActions: 'All actions',
  webMenuResetPos: 'Reset position',
  webMenuClickSoundOn: 'Enable click sound',
  webMenuClickSoundOff: 'Mute click sound',
  webMenuHide: 'Hide pet',
  webExpandPet: 'Expand pet',
  webCollapsePet: 'Collapse pet',
}
