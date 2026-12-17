#!/usr/bin/env bash
# The ad's sound bed: a low drone, a soft knock at each cut, and a brighter tone on the two reveals.
# Usage: sound.sh out.wav duration
set -euo pipefail
out=$1; dur=$2
cuts="4.6 10.4 15.8 25.4 30.6 35.6 42.6"
hits="8.0 14.5 21.8 26.7 45.2"
k=""; for c in $cuts; do k+="+if(gte(t,$c),exp(-(t-$c)*14)*sin(2*PI*92*(t-$c)),0)"; done
h=""; for c in $hits; do h+="+if(gte(t,$c),exp(-(t-$c)*3.2)*(sin(2*PI*660*(t-$c))+0.5*sin(2*PI*990*(t-$c))),0)"; done
drone="0.10*(sin(2*PI*55*t)+0.6*sin(2*PI*82.5*t)+0.3*sin(2*PI*110.4*t))*(0.75+0.25*sin(2*PI*0.11*t))"
ffmpeg -v error -y -f lavfi -i "aevalsrc='$drone+0.45*(0$k)+0.12*(0$h)':s=48000:d=$dur" \
  -af "afade=t=in:d=1.5,afade=t=out:st=$(awk "BEGIN{print $dur-2}"):d=2,lowpass=f=4000,aecho=0.8:0.6:180:0.25,volume=1.6" "$out"
