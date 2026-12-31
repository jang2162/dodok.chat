-- 확인 창과 앞에 있는 앱을 읽거나 다룬다. 확인 창은 앱이 아니라 UserNotificationCenter 의 것이다
--   list            창마다 한 줄: 글 | 버튼들. 없으면 빈 글
--   press <버튼>    그 버튼을 누른다. 없으면 실패한다
--   dismiss         첫 창의 첫 버튼을 누른다(알리기만 하는 창)
--   front           맨 앞에 있는 앱의 이름
--   activate <앱>   그 앱을 앞으로
--   windows <앱>    그 앱의 창 수
--   app-menu <글>   dodok 의 앱 메뉴(메뉴 막대)에서 그 글의 항목을 누른다
--   screen          앱 설정 창에 보이는 것: 글은 그대로, 버튼은 [이름], 잠긴 버튼은 [이름 -]. 창이 없으면 빈 글
--   screen-press <버튼>  앱 설정 창의 버튼을 누른다. 없으면 실패한다
--   screen-at       그 창의 자리와 크기: x,y,w,h
--   screen-close    그 창을 닫는다
--   tray-at         dodok 의 트레이 아이콘 가운데 자리: x,y
--   tray-items      열린 트레이 메뉴의 항목들. 열려 있지 않으면 빈 글
--   tray <글>       열린 트레이 메뉴에서 그 글로 시작하는 항목을 누른다
on run argv
	set verb to item 1 of argv
	tell application "System Events"
		if verb is "front" then return name of first application process whose frontmost is true
		if verb is "activate" then
			set frontmost of process (item 2 of argv) to true
			return ""
		end if
		if verb is "windows" then return (count of windows of process (item 2 of argv)) as text
		if verb is "app-menu" then
			tell process "dodok" to click menu item (item 2 of argv) of menu 1 of menu bar item "dodok" of menu bar 1
			return ""
		end if
		if verb starts with "screen" then
			tell process "dodok"
				if not (exists window "dodok 설정") then
					if verb is "screen" then return ""
					error "앱 설정 창이 없다"
				end if
				set w to window "dodok 설정"
				if verb is "screen-at" then
					set {x, y} to position of w
					set {cx, cy} to size of w
					return (x as text) & "," & (y as text) & "," & (cx as text) & "," & (cy as text)
				end if
				if verb is "screen-close" then
					click (first button of w whose subrole is "AXCloseButton")
					return ""
				end if
				set out to ""
				set found to entire contents of w
				repeat with i from 1 to count of found
					set e to item i of found
					set r to role of e
					if r is "AXStaticText" then
						if verb is "screen" then set out to out & (value of e as text) & linefeed
					else if r is "AXButton" then
						set n to ""
						try
							set n to title of e as text
						end try
						if n is "" or n is "missing value" then set n to description of e as text
						if verb is "screen-press" and n is (item 2 of argv) then
							perform action "AXPress" of e
							return ""
						end if
						if enabled of e then
							set out to out & "[" & n & "]" & linefeed
						else
							set out to out & "[" & n & " -]" & linefeed
						end if
					end if
				end repeat
				if verb is "screen-press" then error "버튼이 없다: " & (item 2 of argv)
				return out
			end tell
		end if
		if verb starts with "tray" then
			tell process "dodok"
				set icon to menu bar item 1 of menu bar 2
				if verb is "tray-at" then
					set {x, y} to position of icon
					set {w, h} to size of icon
					return ((x + w div 2) as text) & "," & ((y + h div 2) as text)
				end if
				if not (exists menu 1 of icon) then return ""
				if verb is "tray-items" then
					set out to ""
					repeat with i in menu items of menu 1 of icon
						set out to out & (name of i as text) & linefeed
					end repeat
					return out
				end if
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
