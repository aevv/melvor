// The mod host for the stock engine: starts the .NET mod loader inside the unmodified
// game, with no engine build and nothing changed in the install directory.
//
//   LD_PRELOAD=libmodhost.so MODHOST_LOADER=<ModHost.Loader.dll> MODHOST_MODS=<dir> ./MelvorIdle2.x86_64
//
// How: Godot starts .NET through libhostfxr.so in the data directory beside the
// executable (modules/mono/mono_gd/gd_mono.cpp, initialize_hostfxr_self_contained):
//
//   hostfxr_get_runtime_delegate(load_assembly_and_get_function_pointer)
//     -> load_assembly_and_get_function_pointer(game dll, "GodotPlugins.Game.Main", "InitializeFromGameProject")
//       -> InitializeFromGameProject(...)          the game's assembly and GodotSharp come up
//
// This library loads libhostfxr.so first and writes a jump over the start of
// hostfxr_get_runtime_delegate. The jump is used once: it puts the original bytes
// back, calls the real function and hands the engine a wrapped delegate, which in turn
// wraps InitializeFromGameProject. When that returns, the loader's
// ModHost.Entry.InitStock() is run through the same delegate (mods are loaded), and one
// entry of the callback table the engine was just given is wrapped so that mods start
// when the engine is fully up and before the game makes its first object.
//
// No libc function is interposed (wrapping dlsym breaks RTLD_NEXT users such as the
// Steam overlay). In any process that has no Godot .NET data directory beside its
// executable, or without MODHOST_LOADER, this does nothing.
//
// Built-in shaders: with MODHOST_SHADER_PATH (or MODHOST_SHADER_DUMP) set, the engine's
// ShaderRD::setup is detoured so that a stage's source can be swapped for a file, which
// is what engine-patches/0001-modhost.patch does in our own engine build. The engine
// has no symbols, so the function's address comes from engine-table.txt (beside this
// library, or MODHOST_ENGINE_TABLE), and nothing is patched unless the engine's version
// and the bytes at that address are the ones the table gives. find-setup.py writes a
// table line for a new engine.
//
// DOTNET_STARTUP_HOOKS was tried first and never runs: the runtime only runs startup
// hooks before a Main, and a hosted component has none.
#define _GNU_SOURCE
#include <dirent.h>
#include <dlfcn.h>
#include <limits.h>
#include <link.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

// Old symbol versions, so the library also loads inside Steam's runtime containers.
__asm__(".symver dlopen,dlopen@GLIBC_2.2.5");
__asm__(".symver dlsym,dlsym@GLIBC_2.2.5");
__asm__(".symver dlerror,dlerror@GLIBC_2.2.5");
__asm__(".symver dladdr,dladdr@GLIBC_2.2.5");
__asm__(".symver memcpy,memcpy@GLIBC_2.2.5");

#define LOG(...) (fprintf(stderr, "MODHOST: " __VA_ARGS__), fputc('\n', stderr))

// hostfxr_delegate_type::hdt_load_assembly_and_get_function_pointer
#define HDT_LOAD_ASSEMBLY_AND_GET_FUNCTION_POINTER 5
// UNMANAGEDCALLERSONLY_METHOD
#define UNMANAGED_CALLERS_ONLY ((const char *)-1)

typedef int32_t (*get_runtime_delegate_fn)(void *context, int32_t type, void **delegate);
typedef int (*load_assembly_fn)(const char *assembly_path, const char *type_name, const char *method_name,
		const char *delegate_type_name, void *reserved, void **delegate);
// godot_plugins_initialize_fn in an export template: four register arguments, bool result.
typedef uintptr_t (*game_init_fn)(void *a, void *b, void *c, uintptr_t d);

#define JUMP_SIZE 12 // mov rax, imm64; jmp rax

static uint8_t *target;
static uint8_t original[JUMP_SIZE];
static load_assembly_fn real_load_assembly;
static game_init_fn real_game_init;
typedef uintptr_t (*script_instance_fn)(uintptr_t a, uintptr_t b, uintptr_t c, uintptr_t d);
static script_instance_fn real_script_instance;

static int write_code(uint8_t *at, const uint8_t *bytes, size_t size) {
	long page = sysconf(_SC_PAGESIZE);
	uint8_t *start = (uint8_t *)((uintptr_t)at & ~(uintptr_t)(page - 1));
	size_t length = (size_t)((at + size) - start);
	if (mprotect(start, length, PROT_READ | PROT_WRITE | PROT_EXEC) != 0) {
		return -1;
	}
	memcpy(at, bytes, size);
	__builtin___clear_cache((char *)at, (char *)at + size);
	return mprotect(start, length, PROT_READ | PROT_EXEC);
}

// A [UnmanagedCallersOnly] static method of ModHost.Entry in the loader assembly.
static void *loader_method(const char *method) {
	const char *loader = getenv("MODHOST_LOADER");
	if (!loader || !*loader || !real_load_assembly) {
		return NULL;
	}
	// "ModHost.Entry, <file name without .dll>"
	const char *file = strrchr(loader, '/');
	file = file ? file + 1 : loader;
	char type_name[512];
	int stem = (int)strlen(file);
	if (stem > 4 && strcmp(file + stem - 4, ".dll") == 0) {
		stem -= 4;
	}
	snprintf(type_name, sizeof type_name, "ModHost.Entry, %.*s", stem, file);

	void *entry = NULL;
	int rc = real_load_assembly(loader, type_name, method, UNMANAGED_CALLERS_ONLY, NULL, &entry);
	if (rc != 0 || !entry) {
		LOG("could not load %s from %s (code 0x%x)", method, loader, (unsigned)rc);
		return NULL;
	}
	return entry;
}

// ScriptManagerBridge.CreateManagedForGodotObjectScriptInstance(script, object, args, count).
// The engine calls it for every C# script instance; the first is the first autoload,
// made after the engine has stored the callback table and before any scene exists.
// That is the first moment the whole Godot API works, and it is where mods start.
static uintptr_t script_instance(uintptr_t a, uintptr_t b, uintptr_t c, uintptr_t d) {
	static int started;
	if (!started) {
		started = 1;
		void (*engine_up)(void) = (void (*)(void))loader_method("EngineUp");
		if (engine_up) {
			engine_up();
		}
	}
	return real_script_instance(a, b, c, d);
}

// The engine's GDMonoCache::ManagedCallbacks is a plain table of function pointers
// (37 of them in 4.7.2), filled in by InitializeFromGameProject. Which slot is which
// depends on the Godot version, so the slot is found by value.
#define CALLBACK_SLOTS 40

static uintptr_t game_init(void *a, void *callbacks, void *c, uintptr_t d) {
	uintptr_t result = real_game_init(a, callbacks, c, d);

	void *(*init)(void) = (void *(*)(void))loader_method("InitStock");
	if (!init) {
		return result;
	}
	LOG("starting loader %s", getenv("MODHOST_LOADER"));
	void *wanted = init();
	void **slots = (void **)callbacks;
	for (int i = 0; wanted && slots && i < CALLBACK_SLOTS; i++) {
		if (slots[i] == wanted) {
			real_script_instance = (script_instance_fn)wanted;
			slots[i] = (void *)script_instance;
			return result;
		}
	}
	void (*deferred)(void) = (void (*)(void))loader_method("EngineUpDeferred");
	if (deferred) {
		deferred();
	}
	return result;
}

static int load_assembly(const char *assembly_path, const char *type_name, const char *method_name,
		const char *delegate_type_name, void *reserved, void **delegate) {
	int rc = real_load_assembly(assembly_path, type_name, method_name, delegate_type_name, reserved, delegate);
	if (rc == 0 && delegate && *delegate && !real_game_init && method_name &&
			strcmp(method_name, "InitializeFromGameProject") == 0) {
		real_game_init = (game_init_fn)*delegate;
		*delegate = (void *)game_init;
	}
	return rc;
}

static int32_t get_runtime_delegate(void *context, int32_t type, void **delegate) {
	// Used once: from here on the function is the original again.
	if (write_code(target, original, JUMP_SIZE) != 0) {
		LOG("could not restore hostfxr_get_runtime_delegate");
		abort();
	}
	int32_t rc = ((get_runtime_delegate_fn)target)(context, type, delegate);
	if (rc == 0 && type == HDT_LOAD_ASSEMBLY_AND_GET_FUNCTION_POINTER && delegate && *delegate) {
		real_load_assembly = (load_assembly_fn)*delegate;
		*delegate = (void *)load_assembly;
	} else {
		LOG("unexpected first hostfxr_get_runtime_delegate call (type %d, code 0x%x): loader not started", type, (unsigned)rc);
	}
	return rc;
}

// ---- built-in shader replacement: a detour of ShaderRD::setup ----

// void ShaderRD::setup(const char *p_vertex_code, const char *p_fragment_code,
//         const char *p_compute_code, const char *p_name), with `this` first.
typedef void (*shader_setup_fn)(void *self, const char *vertex, const char *fragment, const char *compute, const char *name);
static shader_setup_fn real_shader_setup; // the trampoline

#define DETOUR_SIZE 14 // jmp [rip+0]; .quad address: no register is touched
#define DETOUR_MAX 32

static char *read_file(const char *path) {
	FILE *file = fopen(path, "rb");
	if (!file) {
		return NULL;
	}
	char *text = NULL;
	long size;
	if (fseek(file, 0, SEEK_END) == 0 && (size = ftell(file)) >= 0 && fseek(file, 0, SEEK_SET) == 0 &&
			(text = malloc((size_t)size + 1))) {
		if (fread(text, 1, (size_t)size, file) != (size_t)size) {
			free(text);
			text = NULL;
		} else {
			text[size] = 0;
		}
	}
	fclose(file);
	return text;
}

// The text that replaces one stage, to be freed after setup returns, or NULL to leave
// the stage alone. Same rules as _modhost_shader_stage in the engine patch.
static char *shader_stage(const char *code, const char *name, const char *stage) {
	if (!code || !name) {
		return NULL;
	}
	char path[PATH_MAX];
	const char *dump = getenv("MODHOST_SHADER_DUMP");
	if (dump && *dump) {
		mkdir(dump, 0755);
		snprintf(path, sizeof path, "%s/%s.%s.glsl", dump, name, stage);
		FILE *file = fopen(path, "wb");
		if (file) {
			fputs(code, file);
			fclose(file);
		}
	}
	const char *search = getenv("MODHOST_SHADER_PATH");
	while (search && *search) {
		const char *end = strchr(search, ':');
		int length = end ? (int)(end - search) : (int)strlen(search);
		if (length > 0) {
			snprintf(path, sizeof path, "%.*s/%s.%s.glsl", length, search, name, stage);
			char *text = read_file(path);
			if (text) {
				LOG("shader %s.%s.glsl replaced by %s", name, stage, path);
				return text;
			}
		}
		search = end ? end + 1 : NULL;
	}
	return NULL;
}

static void shader_setup(void *self, const char *vertex, const char *fragment, const char *compute, const char *name) {
	char *v = shader_stage(vertex, name, "vertex");
	char *f = shader_stage(fragment, name, "fragment");
	char *c = shader_stage(compute, name, "compute");
	// setup copies what it keeps, so the replacements only have to outlive the call
	real_shader_setup(self, v ? v : vertex, f ? f : fragment, c ? c : compute, name);
	free(v);
	free(f);
	free(c);
}

// The executable's own loaded segments, so that an address from the table is only
// ever read when it is really inside the engine.
struct segment {
	uintptr_t start, end;
	uint32_t flags;
};
static struct segment segments[16];
static int segment_count;

static int main_segments(struct dl_phdr_info *info, size_t size, void *data) {
	(void)size;
	(void)data;
	for (int i = 0; i < info->dlpi_phnum && segment_count < 16; i++) {
		const ElfW(Phdr) *header = &info->dlpi_phdr[i];
		if (header->p_type == PT_LOAD) {
			uintptr_t start = info->dlpi_addr + header->p_vaddr;
			segments[segment_count++] = (struct segment){ start, start + header->p_filesz, header->p_flags };
		}
	}
	return 1; // the first object is the executable
}

static int engine_code(uintptr_t at, size_t size) {
	for (int i = 0; i < segment_count; i++) {
		if ((segments[i].flags & PF_X) && at >= segments[i].start && at + size <= segments[i].end) {
			return 1;
		}
	}
	return 0;
}

static int engine_has(const char *text, size_t size) {
	for (int i = 0; i < segment_count; i++) {
		if ((segments[i].flags & PF_R) && !(segments[i].flags & PF_X) &&
				memmem((void *)segments[i].start, segments[i].end - segments[i].start, text, size)) {
			return 1;
		}
	}
	return 0;
}

// "4.7.2.stable.mono.official.ed1daf0bf": the engine holds the version name and the
// commit hash as two strings.
static int engine_is(const char *version) {
	const char *dot = strrchr(version, '.');
	if (!dot || !dot[1]) {
		return 0;
	}
	char name[128];
	int length = snprintf(name, sizeof name, "%.*s", (int)(dot - version), version);
	if (length <= 0 || length >= (int)sizeof name) {
		return 0;
	}
	return engine_has(name, (size_t)length + 1) && engine_has(dot + 1, strlen(dot + 1));
}

static int hex_digit(char c) {
	return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
}

// No sscanf or strtoul here: glibc 2.38 headers turn both into symbols that Steam's
// runtime does not have.
static int hex_bytes(const char *hex, uint8_t *out, int max) {
	int count = 0;
	for (; hex[0] && hex[1]; hex += 2) {
		int high = hex_digit(hex[0]), low = hex_digit(hex[1]);
		if (count == max || high < 0 || low < 0) {
			return -1;
		}
		out[count++] = (uint8_t)(high << 4 | low);
	}
	return *hex ? -1 : count;
}

static int hex_address(const char *hex, uintptr_t *out) {
	if (hex[0] == '0' && (hex[1] == 'x' || hex[1] == 'X')) {
		hex += 2;
	}
	uintptr_t value = 0;
	int digits = 0;
	for (; *hex; hex++, digits++) {
		int digit = hex_digit(*hex);
		if (digit < 0 || digits == 16) {
			return -1;
		}
		value = value << 4 | (uintptr_t)digit;
	}
	*out = value;
	return digits ? 0 : -1;
}

static int place_detour(uint8_t *at, const uint8_t *expected, int size, void *hook, void **trampoline) {
	uint8_t *moved = mmap(NULL, DETOUR_MAX + DETOUR_SIZE, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
	if (moved == MAP_FAILED) {
		return -1;
	}
	// the function's first instructions, then a jump to the rest of it
	uint8_t jump[DETOUR_MAX] = { 0xFF, 0x25, 0, 0, 0, 0 };
	uintptr_t to = (uintptr_t)at + (uintptr_t)size;
	memcpy(moved, expected, (size_t)size);
	memcpy(moved + size, jump, 6);
	memcpy(moved + size + 6, &to, sizeof to);
	if (mprotect(moved, DETOUR_MAX + DETOUR_SIZE, PROT_READ | PROT_EXEC) != 0) {
		munmap(moved, DETOUR_MAX + DETOUR_SIZE);
		return -1;
	}
	*trampoline = moved;
	to = (uintptr_t)hook;
	memcpy(jump + 6, &to, sizeof to);
	memset(jump + DETOUR_SIZE, 0x90, DETOUR_MAX - DETOUR_SIZE);
	return write_code(at, jump, (size_t)size);
}

static void shader_detour(void) {
	const char *path = getenv("MODHOST_SHADER_PATH");
	const char *dump = getenv("MODHOST_SHADER_DUMP");
	if (!(path && *path) && !(dump && *dump)) {
		return;
	}
	char table[PATH_MAX];
	const char *given = getenv("MODHOST_ENGINE_TABLE");
	Dl_info self;
	if (given && *given) {
		snprintf(table, sizeof table, "%s", given);
	} else if (dladdr((void *)shader_detour, &self) && self.dli_fname && strrchr(self.dli_fname, '/')) {
		snprintf(table, sizeof table, "%.*s/engine-table.txt", (int)(strrchr(self.dli_fname, '/') - self.dli_fname), self.dli_fname);
	} else {
		LOG("built-in shaders not replaced: no engine table (set MODHOST_ENGINE_TABLE)");
		return;
	}
	FILE *file = fopen(table, "r");
	if (!file) {
		LOG("built-in shaders not replaced: cannot read %s", table);
		return;
	}
	dl_iterate_phdr(main_segments, NULL);

	// version  function  address  bytes
	char line[512];
	int known = 0;
	while (fgets(line, sizeof line, file)) {
		char *rest = line;
		char *version = strtok_r(rest, " \t\r\n", &rest);
		char *function = strtok_r(rest, " \t\r\n", &rest);
		char *where = strtok_r(rest, " \t\r\n", &rest);
		char *hex = strtok_r(rest, " \t\r\n", &rest);
		uintptr_t address;
		if (!hex || version[0] == '#' || strcmp(function, "ShaderRD::setup") != 0 || hex_address(where, &address) != 0 ||
				!engine_is(version)) {
			continue;
		}
		known = 1;
		uint8_t expected[DETOUR_MAX];
		int size = hex_bytes(hex, expected, DETOUR_MAX);
		// two builds of one version (release and debug templates) have a line each
		if (size < DETOUR_SIZE || !engine_code(address, (size_t)size) || memcmp((void *)address, expected, (size_t)size) != 0) {
			continue;
		}
		fclose(file);
		if (place_detour((uint8_t *)address, expected, size, (void *)shader_setup, (void **)&real_shader_setup) != 0) {
			LOG("built-in shaders not replaced: could not patch ShaderRD::setup at 0x%lx", (unsigned long)address);
			return;
		}
		LOG("ShaderRD::setup detoured at 0x%lx (%s)", (unsigned long)address, version);
		return;
	}
	fclose(file);
	if (known) {
		LOG("built-in shaders not replaced: %s knows this engine's version, but the code at its address for ShaderRD::setup is different", table);
	} else {
		LOG("built-in shaders not replaced: %s has no line for this engine", table);
	}
}

// <directory of the executable>/data_*/libhostfxr.so, which is where an exported Godot
// .NET game keeps its runtime.
static int find_hostfxr(char *out, size_t size) {
	char exe[PATH_MAX];
	ssize_t length = readlink("/proc/self/exe", exe, sizeof exe - 1);
	if (length <= 0) {
		return 0;
	}
	exe[length] = 0;
	char *slash = strrchr(exe, '/');
	if (!slash) {
		return 0;
	}
	*slash = 0;
	DIR *dir = opendir(exe);
	if (!dir) {
		return 0;
	}
	int found = 0;
	struct dirent *entry;
	while (!found && (entry = readdir(dir))) {
		if (strncmp(entry->d_name, "data_", 5) != 0) {
			continue;
		}
		snprintf(out, size, "%s/%s/libhostfxr.so", exe, entry->d_name);
		found = access(out, R_OK) == 0;
	}
	closedir(dir);
	return found;
}

__attribute__((constructor)) static void modhost_preload(void) {
	const char *loader = getenv("MODHOST_LOADER");
	char hostfxr[PATH_MAX + 300];
	if (!loader || !*loader || !find_hostfxr(hostfxr, sizeof hostfxr)) {
		return;
	}
	shader_detour();
	// The engine's own dlopen of this path later gets the same, already patched, library.
	void *lib = dlopen(hostfxr, RTLD_NOW);
	if (!lib) {
		LOG("could not open %s: %s", hostfxr, dlerror());
		return;
	}
	target = (uint8_t *)dlsym(lib, "hostfxr_get_runtime_delegate");
	if (!target) {
		LOG("%s has no hostfxr_get_runtime_delegate", hostfxr);
		return;
	}
	uint8_t jump[JUMP_SIZE] = { 0x48, 0xB8, 0, 0, 0, 0, 0, 0, 0, 0, 0xFF, 0xE0 };
	uintptr_t to = (uintptr_t)get_runtime_delegate;
	memcpy(jump + 2, &to, sizeof to);
	memcpy(original, target, JUMP_SIZE);
	if (write_code(target, jump, JUMP_SIZE) != 0) {
		LOG("could not patch hostfxr_get_runtime_delegate");
		target = NULL;
		return;
	}
	LOG("stock engine host ready (%s)", hostfxr);
}
