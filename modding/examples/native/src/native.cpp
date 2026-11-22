// The smallest native mod: a GDExtension with one class the engine itself knows.
// The loader loads <mod>/*.gdextension before ModInit; Mod.cs then calls the class.
#include <gdextension_interface.h>
#include <godot_cpp/classes/engine.hpp>
#include <godot_cpp/classes/object.hpp>
#include <godot_cpp/core/class_db.hpp>
#include <godot_cpp/godot.hpp>
#include <godot_cpp/variant/utility_functions.hpp>

using namespace godot;

class ModNative : public Object {
	GDCLASS(ModNative, Object)

protected:
	static void _bind_methods() {
		ClassDB::bind_method(D_METHOD("hello", "from"), &ModNative::hello);
	}

public:
	String hello(const String &p_from) {
		Dictionary v = Engine::get_singleton()->get_version_info();
		String out = vformat("native code called from %s, engine %s", p_from, v["string"]);
		UtilityFunctions::print("MODNATIVE: ", out);
		return out;
	}
};

static void initialize(ModuleInitializationLevel p_level) {
	if (p_level == MODULE_INITIALIZATION_LEVEL_SCENE) {
		GDREGISTER_CLASS(ModNative);
	}
}

static void uninitialize(ModuleInitializationLevel p_level) {}

extern "C" GDExtensionBool GDE_EXPORT modnative_init(GDExtensionInterfaceGetProcAddress p_get_proc_address, GDExtensionClassLibraryPtr p_library, GDExtensionInitialization *r_initialization) {
	GDExtensionBinding::InitObject init(p_get_proc_address, p_library, r_initialization);
	init.register_initializer(initialize);
	init.register_terminator(uninitialize);
	init.set_minimum_library_initialization_level(MODULE_INITIALIZATION_LEVEL_SCENE);
	return init.init();
}
