#!/bin/bash
# Host state that a sandbox could leave behind. Usage: tests/snapshot.sh <repo>
echo "containers: $(docker ps -a --filter label=uao=main --format '{{.Names}}' | sort | tr '\n' ' ')"
echo "networks:   $(docker network ls --filter label=uao=main --format '{{.Name}}' | sort | tr '\n' ' ')"
echo "dangling volumes: $(docker volume ls -q -f dangling=true | wc -l)"
echo "sandbox bridge processes: $(powershell.exe -NoProfile -Command "@(Get-CimInstance Win32_Process | Where-Object { \$_.CommandLine -match 'uao-main-|\.uao.brains' -and \$_.Name -ne 'powershell.exe' }).Count" | tr -d '\r')"
echo "brain folders: $(ls ~/.uao/brains | wc -l)   temp files: $(ls ~/.uao/tmp | wc -l)"
echo "repo head: $(git -C "$1" log -1 --format='%h %s')"
echo "repo refs: $(git -C "$1" for-each-ref --format='%(refname)' | tr '\n' ' ')"
echo "repo status: [$(git -C "$1" status --porcelain | tr '\n' ' ')]   unreachable objects: $(git -C "$1" fsck --unreachable --no-reflogs 2>/dev/null | wc -l)"
echo "repo files: $(git -C "$1" ls-files | tr '\n' ' ')"
