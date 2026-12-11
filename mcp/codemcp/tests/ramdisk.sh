#!/usr/bin/env bash
set -euo pipefail
work=$1
binary=$2
mkdir -p "$work/root"/{bin,proc,one,two,dev}
cp "$binary" "$work/root/bin/codemcp"
cp "$(command -v busybox)" "$work/root/bin/busybox"
while read -r library; do
    cp -L --parents "$library" "$work/root"
done < <(ldd "$(command -v busybox)" | awk '{ for(i=1;i<=NF;i++) if($i ~ /^\//) print $i }')
for applet in sh mount stat; do ln -s busybox "$work/root/bin/$applet"; done
printf '%s\n' 'alpha fixture' > "$work/root/one/readme.txt"
printf '%s\n' 'beta fixture' > "$work/root/two/readme.txt"
printf '%s\n' 'sensitive fixture' > "$work/root/one/.env"
ln -s /two/readme.txt "$work/root/one/link.txt"
cp "$work"/{ca.pem,guest.pem,guest.key,pin} "$work/root/"
cat > "$work/root/init" <<'INNER'
#!/bin/sh
set -eu
export PATH=/bin
mount -t proc proc /proc
read -r pin < /pin
printf '{"port":5040,"cert":"/guest.pem","key":"/guest.key","client_ca":"/ca.pem","clients":["%s"],"sources":{"one":{"root":"/one","device":%s,"inode":%s},"two":{"root":"/two","device":%s,"inode":%s}}}\n' \
    "$pin" "$(stat -c %d /one)" "$(stat -c %i /one)" "$(stat -c %d /two)" "$(stat -c %i /two)" > /config.json
exec /bin/codemcp serve /config.json
INNER
chmod 700 "$work/root/init"
(cd "$work/root" && find . -print0 | cpio --null --quiet -o -H newc | gzip) > "$work/initrd.gz"
