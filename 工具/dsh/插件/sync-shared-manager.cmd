@echo off
setlocal
set "TASK_ROOT=%~dp0"
copy /Y "%TASK_ROOT%dsh-shared-manager\shared-manager.js" "%TASK_ROOT%..\deepseek-harness-vscode-custom\shared-manager.js" >nul || exit /b 1
copy /Y "%TASK_ROOT%dsh-shared-manager\shared-manager.js" "%TASK_ROOT%..\deepseek-harness-pycharm-custom\src\main\resources\shared-manager.js" >nul || exit /b 1
echo Shared DSH manager synchronized to VS Code and PyCharm packages.
endlocal
