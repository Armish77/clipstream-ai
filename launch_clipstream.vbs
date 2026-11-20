Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

appDir = "C:\Users\armis\.gemini\antigravity\scratch\clipstream-ai"

' Check if port 3001 is listening
cmdCheck = "cmd /c netstat -ano | findstr :3001 | findstr LISTENING"
ret = WshShell.Run(cmdCheck, 0, True)

If ret <> 0 Then
    ' Server is not running, launch node in background hidden
    WshShell.CurrentDirectory = appDir
    WshShell.Run "node """ & appDir & "\server\index.js""", 0, False
    WScript.Sleep 1500
End If

' Open website in default browser
WshShell.Run "http://localhost:3001"
