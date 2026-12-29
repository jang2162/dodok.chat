// 앱의 확인 창과 같은 것을 띄운다 — 앱은 rfd 로 CFUserNotification 을 쓰고, 그 창은 앱이 아니라 UserNotificationCenter 가 그린다.
// 누른 버튼을 한 줄로 낸다: install | later | none
import Foundation

var response: CFOptionFlags = 0
let failed = CFUserNotificationDisplayAlert(
  60, kCFUserNotificationNoteAlertLevel, nil, nil, nil,
  "dodok 업데이트" as CFString, "새 버전 0.0.2를 설치하고 다시 시작할까요?" as CFString,
  "설치하고 다시 시작" as CFString, "나중에" as CFString, nil, &response)
switch (failed, response & 0x3) {
case (0, CFOptionFlags(kCFUserNotificationDefaultResponse)): print("install")
case (0, CFOptionFlags(kCFUserNotificationAlternateResponse)): print("later")
default: print("none")
}
