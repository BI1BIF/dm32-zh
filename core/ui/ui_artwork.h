// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
#ifndef RFOUNDRY_UI_ARTWORK_H
#define RFOUNDRY_UI_ARTWORK_H

#include "gfx.h"

#if CONFIG_UI_ARTWORK
bool ui_artwork_draw(bool boot, color_t bg, color_t fg);
#endif

#endif
