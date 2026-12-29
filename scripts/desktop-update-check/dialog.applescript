-- 확인 창과 앞에 있는 앱을 읽거나 다룬다. 확인 창은 앱이 아니라 UserNotificationCenter 의 것이다
--   list            창마다 한 줄: 글 | 버튼들. 없으면 빈 글
--   press <버튼>    그 버튼을 누른다. 없으면 실패한다
--   dismiss         첫 창의 첫 버튼을 누른다(알리기만 하는 창)
--   front           맨 앞에 있는 앱의 이름
--   activate <앱>   그 앱을 앞으로
--   windows <앱>    그 앱의 창 수
--   tray <글>       dodok 의 트레이 메뉴에서 그 글로 시작하는 항목을 누른다
on run argv
	set verb to item 1 of argv
	tell application "System Events"
		if verb is "front" then return name of first application process whose frontmost is true
		if verb is "activate" then
			set frontmost of process (item 2 of argv) to true
			return ""
		end if
		if verb is "windows" then return (count of windows of process (item 2 of argv)) as text
		if verb is "tray" then
			tell process "dodok"
				set icon to menu bar item 1 of menu bar 2
				click icon
				delay 0.5
				click (first menu item of menu 1 of icon whose name starts with (item 2 of argv))
			end tell
			return ""
		end if
		if not (exists process "UserNotificationCenter") then
			if verb is "press" then error "확인 창이 없다"
			return ""
		end if
		tell process "UserNotificationCenter"
			if verb is "press" then
				click button (item 2 of argv) of window 1
				return "pressed " & item 2 of argv
			end if
			if verb is "dismiss" then
				click button 1 of window 1
				return ""
			end if
			set out to ""
			repeat with w in windows
				set texts to ""
				repeat with t in static texts of w
					set texts to texts & (value of t as text) & " "
				end repeat
				set names to ""
				repeat with b in buttons of w
					set names to names & "[" & (name of b as text) & "]"
				end repeat
				set out to out & texts & "| " & names & linefeed
			end repeat
			return out
		end tell
	end tell
end run
