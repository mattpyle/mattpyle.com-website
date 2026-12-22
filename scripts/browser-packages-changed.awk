function package_name(entry,  parts, count) {
  count = split(entry, parts, "node_modules/")
  return count > 1 ? parts[count] : ""
}

FNR == 1 { side++; entry = ""; in_dependencies = 0 }
{ sub(/\r$/, "") }

/^    "[^"]*": \{/ {
  split($0, quoted, "\"")
  entry = quoted[2]
  entries[side]++
  paths[entry] = 1
  if (package_name(entry) != "") present[side, package_name(entry)] = 1
  content[side, entry] = $0
  in_dependencies = 0
  next
}
/^    \}/ { entry = ""; next }
entry != "" {
  content[side, entry] = content[side, entry] "\n" $0
  if ($0 ~ /^      "(dependencies|optionalDependencies|peerDependencies)": \{$/) in_dependencies = 1
  else if ($0 ~ /^      \}/) in_dependencies = 0
  else if (in_dependencies) {
    split($0, quoted, "\"")
    name = package_name(entry)
    needs[name] = needs[name] " " quoted[2]
  }
}

END {
  if (side != 2 || !entries[1] || !entries[2]) { print "unsure: a lockfile holds no package entry"; exit }
  last = split(roots, queue, " ")
  if (last == 0) { print "unsure: no browser package was named"; exit }
  for (i = 1; i <= last; i++) {
    if (!((2, queue[i]) in present)) { print "unsure: " queue[i] " is not in the lockfile"; exit }
    needed[queue[i]] = 1
  }
  for (i = 1; i <= last; i++) {
    count = split(needs[queue[i]], names, " ")
    for (j = 1; j <= count; j++) if (!(names[j] in needed)) { needed[names[j]] = 1; queue[++last] = names[j] }
  }
  for (entry in paths) {
    if ((package_name(entry) in needed) && content[1, entry] != content[2, entry]) changed = changed " " entry
  }
  print (changed == "" ? "unchanged" : "changed:" changed)
}
