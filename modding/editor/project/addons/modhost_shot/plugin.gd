@tool
extends EditorPlugin
# Drives the editor from files, the way the devtools mod drives the game, so an attached
# editor can be checked with its window hidden. Off unless MODEDITOR_DIR is set.
# Write commands, one per line, to <dir>/cmd; <dir>/done gets one line per command.
#   shot <name>      <dir>/<name>.png of the editor window
#   press <text>     press the first visible button with that text (e.g. Remote)
#   select <node>   select the first row called that in the Remote scene tree, which
#                    puts the game's live node in the inspector
#   set <property> <value>   change a property of the inspected object as if typed
#                    into the inspector (value as GDScript writes it: false, 0.5, "x")
#   texts <name>     <dir>/<name>.txt: every visible button, label and tree row
#   quit

var dir := OS.get_environment("MODEDITOR_DIR")

func _enter_tree() -> void:
	if dir == "":
		return
	var timer := Timer.new()
	timer.wait_time = 0.25
	timer.autostart = true
	timer.timeout.connect(_poll)
	add_child(timer)
	_write("done", "ready\n")

func _write(name: String, text: String) -> void:
	var f := FileAccess.open(dir.path_join(name), FileAccess.WRITE)
	f.store_string(text)

func _poll() -> void:
	var path := dir.path_join("cmd")
	if not FileAccess.file_exists(path):
		return
	var lines := FileAccess.get_file_as_string(path).split("\n", false)
	DirAccess.remove_absolute(path)
	var report := ""
	for line in lines:
		report += line + " -> " + _run(line.strip_edges()) + "\n"
	_write("done", report)

func _run(line: String) -> String:
	var p := line.split(" ", false, 1)
	var arg := p[1] if p.size() > 1 else ""
	match p[0]:
		"shot":
			var image := get_tree().root.get_texture().get_image()
			image.save_png(dir.path_join(arg + ".png"))
			return "%dx%d" % [image.get_width(), image.get_height()]
		"press":
			var button := _find_button(get_tree().root, arg)
			if button == null:
				return "no visible button with that text"
			button.pressed.emit()
			if button.toggle_mode:
				button.button_pressed = true
			return "pressed " + str(button.get_path())
		"select":
			var item := _find_row(get_tree().root, arg)
			if item == null:
				return "no such row in the remote tree"
			var tree := item.get_tree()
			var up := item.get_parent()
			while up != null:
				up.collapsed = false
				up = up.get_parent()
			tree.set_selected(item, 0)
			tree.scroll_to_item(item)
			return "selected"
		"set":
			var q := arg.split(" ", false, 1)
			var prop := _find_property(get_tree().root, q[0])
			if prop == null:
				return "no such property in the inspector"
			prop.emit_changed(q[0], str_to_var(q[1]))
			return "set"
		"texts":
			var out: PackedStringArray = []
			_texts(get_tree().root, out)
			_write(arg + ".txt", "\n".join(out) + "\n")
			return "%d lines" % out.size()
		"quit":
			get_tree().quit()
			return "bye"
	return "unknown command"

func _find_button(node: Node, text: String) -> BaseButton:
	if node is Button and node.is_visible_in_tree() and (node.text == text or node.tooltip_text == text):
		return node
	for child in node.get_children(true):
		var found := _find_button(child, text)
		if found != null:
			return found
	return null

func _find_property(node: Node, name: String) -> EditorProperty:
	if node is EditorProperty and node.get_edited_property() == name:
		return node
	for child in node.get_children(true):
		var found := _find_property(child, name)
		if found != null:
			return found
	return null

func _find_row(node: Node, text: String) -> TreeItem:
	if node.is_class("EditorDebuggerTree") and node.is_visible_in_tree():
		var item: TreeItem = node.get_root()
		while item != null:
			if item.get_text(0) == text:
				return item
			item = item.get_next_in_tree()
	for child in node.get_children(true):
		var found := _find_row(child, text)
		if found != null:
			return found
	return null

func _texts(node: Node, out: PackedStringArray) -> void:
	if node is CanvasItem and not node.is_visible_in_tree():
		return
	if node is Button and node.text != "":
		out.append("button\t" + node.text)
	elif node is EditorProperty:
		out.append("property\t" + node.get_edited_property() + "\t" + str(node.get_edited_object().get(node.get_edited_property())))
	elif node is Label and node.text != "":
		out.append("label\t" + node.text)
	elif node is Tree:
		var item: TreeItem = node.get_root()
		while item != null:
			out.append("tree\t" + str(node.name) + "\t" + item.get_text(0))
			item = item.get_next_in_tree()
	for child in node.get_children(true):
		_texts(child, out)
