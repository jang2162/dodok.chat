-- 확인 창을 읽거나 버튼을 누른다. 진짜 창은 앱이 아니라 UserNotificationCenter 의 것이다
--   osascript dialog.applescript list           창마다 한 줄: 글 | 버튼들. 없으면 빈 글
--   osascript dialog.applescript press <버튼>   그 버튼을 누른다. 없으면 실패한다
on run argv
	set out to ""
	tell application "System Events"
		if not (exists process "UserNotificationCenter") then
			if item 1 of argv is "press" then error "확인 창이 없다"
			return ""
		end if
		tell process "UserNotificationCenter"
			if item 1 of argv is "press" then
				click button (item 2 of argv) of window 1
				return "pressed " & item 2 of argv
			end if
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
		end tell
	end tell
	return out
end run
