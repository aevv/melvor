// MODHOST shadertheme: the palette remap, done where every interface pixel is drawn.
// The palette arrives in the engine's global shader uniform buffer, written by Mod.cs
// (the game has no shader globals of its own, so ours start at 0):
//   data[0]       marker (also at data[19]); without it this shader changes nothing
//   data[1]       x strength 0..1, y what to do with plain textures (0 leave, 1 chrome
//                 pixels only, 2 everything)
//   data[2..9]    the dark-to-light ramp: rgb, and in a the game lightness it stands for
//   data[10..18]  the colour families: rgb, and in a the game hue (degrees) at its centre
// The rules are Palette.cs of the theme mod, moved to GLSL.
#define MODHOST_MARKER vec4(1961.0, 0.3125, -77.5, 4.0)

bool modhost_on() {
	return global_shader_uniforms.data[0] == MODHOST_MARKER && global_shader_uniforms.data[19] == MODHOST_MARKER;
}

vec3 modhost_ramp(float p_lightness) {
	for (int i = 3; i <= 9; i++) {
		vec4 hi = global_shader_uniforms.data[i];
		if (p_lightness <= hi.a) {
			vec4 lo = global_shader_uniforms.data[i - 1];
			return mix(lo.rgb, hi.rgb, clamp((p_lightness - lo.a) / max(hi.a - lo.a, 0.0001), 0.0, 1.0));
		}
	}
	return global_shader_uniforms.data[9].rgb;
}

vec3 modhost_family(float p_hue) {
	for (int i = 11; i <= 18; i++) {
		vec4 hi = global_shader_uniforms.data[i];
		if (p_hue <= hi.a) {
			vec4 lo = global_shader_uniforms.data[i - 1];
			return mix(lo.rgb, hi.rgb, clamp((p_hue - lo.a) / max(hi.a - lo.a, 0.0001), 0.0, 1.0));
		}
	}
	return global_shader_uniforms.data[18].rgb;
}

// rgb: the palette's colour for c. a: 0 where c was chrome (grey or warm and dull),
// 1 where it was a colour with a meaning, between the two near the limit.
// p_code_colour: white there is white text or a white fill, and takes the top of the
// ramp (which a light palette makes dark); white inside a picture is left alone.
vec4 modhost_map(vec3 c, bool p_solid, bool p_code_colour) {
	float hi = max(c.r, max(c.g, c.b));
	float lo = min(c.r, min(c.g, c.b));
	if (lo >= 0.999) {
		return vec4(p_code_colour ? modhost_ramp(1.0) : c, 0.0);
	}
	if (hi <= 0.001) {
		return vec4(p_solid ? modhost_ramp(0.0) : c, 0.0); // see-through black is a shadow
	}
	float delta = hi - lo;
	float saturation = delta / hi;
	float hue = 0.0;
	if (delta > 0.0001) {
		if (hi == c.r) {
			hue = 60.0 * ((c.g - c.b) / delta);
		} else if (hi == c.g) {
			hue = 60.0 * ((c.b - c.r) / delta + 2.0);
		} else {
			hue = 60.0 * ((c.r - c.g) / delta + 4.0);
		}
		if (hue < 0.0) {
			hue += 360.0;
		}
	}
	float lightness = dot(c, vec3(0.2126, 0.7152, 0.0722));
	bool warm = hue >= 12.0 && hue <= 62.0;
	float chrome_limit = warm ? 0.52 : 0.16;
	vec3 chrome = modhost_ramp(lightness);
	if (saturation <= chrome_limit) {
		return vec4(chrome, 0.0);
	}
	// keep the game's lightness, take the palette's hue and most of its saturation
	vec3 family = modhost_family(hue);
	float family_max = max(family.r, max(family.g, family.b));
	float family_sat = 1.0 - min(family.r, min(family.g, family.b)) / max(family_max, 0.0001);
	float target_sat = family_sat * 0.75 + saturation * 0.25;
	float fix = family_sat <= 0.0001 ? 0.0 : target_sat / family_sat;
	vec3 coloured = (vec3(family_max) - (vec3(family_max) - family) * fix) * (family_max <= 0.0 ? 0.0 : hi / family_max);
	float blend = clamp((saturation - chrome_limit) / 0.12, 0.0, 1.0);
	return vec4(mix(chrome, coloured, blend), blend);
}

// p_code_colour: the texture gave plain white, so the colour came from code or a theme
// (flat style boxes, text, colour rects, anything tinted): always interface.
// p_ninepatch: a stretched frame texture: always interface.
// Anything else is a picture, and data[1].y says what happens to those.
vec4 modhost_theme(vec4 p_color, bool p_code_colour, bool p_ninepatch) {
	if (!modhost_on()) {
		return p_color;
	}
	vec4 settings = global_shader_uniforms.data[1];
	vec4 mapped = modhost_map(p_color.rgb, p_color.a >= 0.99, p_code_colour);
	float amount = settings.x;
	if (!p_code_colour && !p_ninepatch) {
		if (settings.y < 0.5) {
			amount = 0.0;
		} else if (settings.y < 1.5) {
			amount *= 1.0 - mapped.a;
		}
	}
	return vec4(mix(p_color.rgb, mapped.rgb, amount), p_color.a);
}
