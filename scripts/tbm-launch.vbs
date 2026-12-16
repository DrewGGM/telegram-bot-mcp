' Launches the daemon supervisor with no visible console window. Started at
' logon by the Scheduled Task, or by the Startup-folder shim install-windows.ps1
' writes when registering a task needs elevation.
Dim shell, fso, here
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
' 0 = hidden window, False = don't wait for it to finish.
shell.Run """" & here & "\tbm-run.cmd""", 0, False
