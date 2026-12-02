#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 The RadioFoundry Authors
# Render DM-32UV at the native panel size, with its indexed palette and bezel insets.
set -euo pipefail

cd "$(dirname "$0")/.."
out=${1:-build/dm32-zh-bench/current}
glyphs=${2:-core/ui/cjk_font_data.c}
mkdir -p "$out"

menu_flag=
if [[ $(realpath "$glyphs") == $(realpath core/ui/cjk_font_data.c) ]]; then
    menu_flag=' -DCONFIG_CJK_MENU_FONT=1'
fi
make -C tests/host -B uiSim \
    "UI_LANG_FLAG=-I../../core/ui -DCONFIG_LANG_ZH=1 -DCONFIG_P25=1 -DCONFIG_NXDN=1 -DCONFIG_UI_RESPONSIVE=1 -DCONFIG_FM_RX_PROFILE=1$menu_flag" \
    "CJK=../../core/ui/cjk_font.c $(realpath "$glyphs")"

export UI_LANG=zh
shot() {
    local name=$1 script=$2
    shift 2
    tests/host/uiSim --geom 240x320i10x5 --scale 1 --script "$script" --out "$out/$name.png" "$@"
}

shot settings 'ok 7 2 expect:screen=group'
shot settings-light 'theme:light ok 7 2 expect:screen=group'
shot brightness 'ok 7 2 ok 5 0 down ok expect:set5=49'
keys='keypad-light ok 7 2 down down down down down down down down expect:focus=键盘背光 ok'
shot panel-keypad-preview "$keys up expect:key-light=10 up expect:key-light=20 back expect:key-light=0 ok up ok reboot expect:key-light=10 $keys up expect:key-light=20" --panel
shot panel-audio-profiles 'ok 7 1 down down down down down down down down down down down expect:focus=FM_接收音色 expect:shows=原声 ok expect:shows=低频保留 ok expect:shows=人声清晰 ok expect:shows=浑厚_Boost ok expect:shows=原声 ok ok ok expect:shows=浑厚_Boost' --panel
shot panel-menu 'gps:fix utc:130800 ok expect:screen=hub expect:shows=Local_repeaters' --panel
menu='gps:fix utc:130800 ok wait:200'
slide_ticks=''
for _ in {1..10}; do slide_ticks+=' tick:16 expect:rows-max=6'; done
shot panel-slide-start "$menu tap:down expect:focus=消息 expect:sliding=1 expect:next-frame=1 expect:rows-max=6" --panel
shot panel-slide-end "$menu tap:down $slide_ticks expect:focus=消息 expect:sliding=0 expect:next-frame=0" --panel
shot panel-slide-refresh "$menu tap:down battery:76,0 expect:sliding=1 expect:next-frame=1 expect:rows-max=0 $slide_ticks expect:sliding=0 expect:next-frame=1 tick:16 expect:shows=76 expect:next-frame=0" --panel
shot panel-slide-burst "$menu tap:down tick:24 tap:down expect:focus=最近通联 expect:sliding=0" --panel
shot panel-slide-wrap "$menu tap:up expect:focus=设置 expect:sliding=0" --panel
shot panel-slide-select "$menu tap:down expect:sliding=1 tap:ok expect:screen=messages expect:sliding=0" --panel
shot panel-channels 'gps:fix utc:130800 ok 5 expect:screen=channels expect:focus=3_' --panel
shot panel-frequency-entry 'gps:fix utc:130800 ok 5 ok down down down ok 4 4 6 0 expect:screen=channel expect:showsraw=<446.0_>' --panel
if [[ -n "$menu_flag" ]]; then
    shot panel-display 'gps:fix utc:130800 ok 7 2 expect:screen=group expect:hides=键盘背光 expect:shows=时区' --panel
    shot panel-display-scrolled 'ok 7 2 down down down down down down down down down expect:screen=group expect:shows=时区' --panel
fi
shot dmr 'rx:9991234,91,g,北京中继_BI1BIF'
shot dmr-private 'rx:9995678,0,p'
shot dmr-tier-3 't3 dlpos:3 t3ring:101125'
shot p25 'p25 chkind:3,p25,本地_P25 dlpos:3 dlmode:p25 p25rx:9991234,91 expect:shows=ID_9991234'
shot nxdn 'nxdn chkind:3,nxdn,本地_NXDN dlpos:3 dlmode:nxdn nxdnrx:3100,91 expect:shows=ID_3100'
shot aprs 'aprs:message ok 2 ok expect:screen=message expect:shows=Hello_APRS'
shot aprs-station 'aprs:heard ok'
shot message 'msg:9991234,已到达中继台，请确认频道。 ctx'
shot gps-off 'gps:off expect:shows=--:--'
shot gps-search 'gps:search utc:130800 expect:shows=13:08'
shot gps-search-hidden 'gps:search utc:130800 wait:500 expect:shows=13:08'
shot gps-search-return 'gps:search utc:130800 wait:1000 expect:shows=13:08'
shot gps-fix 'gps:fix utc:130800 rx:9991234,91,g,北京中继_BI1BIF expect:shows=13:08'
shot time-zone 'gps:fix utc:200800 ok 7 2 down down down down down down down down ok 3 2 ok expect:shows=UTC+08:00 expect:shows=04:08'
shot clock-reboot 'gps:fix utc:200800 ok 7 2 down down down down down down down down ok 3 2 ok reboot expect:shows=04:08'
shot top-strip-84 'gps:fix utc:130800 expect:shows=84 expect:hides=84%'
shot panel-strip-84 'gps:fix utc:130800 expect:shows=84 expect:hides=84%' --panel
shot panel-strip-100 'battery:100 gps:fix utc:130800 expect:shows=100 expect:hides=100%' --panel
shot panel-strip-mid 'battery:54 gps:fix utc:130800 expect:shows=54 expect:hides=54%' --panel
shot panel-strip-low 'battery:9 gps:search utc:130800 expect:shows=9' --panel
shot panel-strip-crowded 'battery:100 gps:fix utc:130800 msg:9991234,台架测试 wait:9000 chkind:3,nxdn,本地_NXDN dlpos:3 dlmode:nxdn ok 6 1 wait:3000 long:quick wait:3000 expect:scanning=1 expect:locked=1 expect:shows=NXDN expect:shows=扫描' --panel

dual='gps:fix utc:130800 quick 7 ctx 3 5 ok wait:3000 expect:dual=1 expect:screen=home expect:shows=双守'
shot panel-dual-slide "$dual ok wait:200 tap:down tune:b,0 expect:sliding=1 expect:rows-max=0 $slide_ticks expect:sliding=0" --panel
shot panel-dual-picker 'gps:fix utc:130800 quick 7 ctx 3 expect:shows=1_Base_repeater expect:shows=146.940' --panel
shot panel-dual-standby "$dual expect:sel=A expect:pos=3 expect:bpos=5" --panel
shot panel-dual-rx-a "$dual tune:a rx:9997777,3100,g wait:500 expect:rx=A" --panel
shot panel-dual-rx-b "$dual tune:b rx:9991234,91,g wait:500 expect:rx=B expect:sel=A" --panel
shot panel-dual-tx-a "$dual pttdown expect:tx=1 expect:sel=A" --panel
shot panel-dual-tx-b "$dual ctx 1 wait:500 pttdown expect:tx=1 expect:sel=B" --panel
shot panel-dual-crowded "battery:100 msg:9991234,台架测试 wait:9000 $dual long:quick wait:3000 tune:b rx:9991234,91,g wait:500 expect:rx=B expect:locked=1 expect:shows=100 expect:hides=100% expect:shows=13:08" --panel
shot panel-dual-mixed 'gps:fix utc:130800 quick 7 wait:3000 expect:bpos=4 tune:b fmrx wait:500 expect:dual=1 expect:screen=home expect:rx=B expect:sel=A expect:shows=FM_信号 expect:shows=-84_dBm expect:hides=正在接收' --panel
shot panel-dual-vfo 'gps:search utc:122200 dlvfo:439600000 dlmode:dmr quick 7 ctx 1 vfokey 4 3 8 5 6 0 0 ok wait:3000 tune:b fmrx expect:rx=B expect:shows=FM_信号 expect:shows=无亚音_25k expect:shows=-84_dBm expect:hides=正在接收' --panel
shot panel-dual-two-rx 'receivers:2 quick 7 ctx 3 5 ok rxa:9991234,91,g wait:300 rxb:9997777,3100,g wait:300 expect:rx=A expect:shows=-71_dBm expect:shows=-92_dBm expect:hides=正在接收' --panel
