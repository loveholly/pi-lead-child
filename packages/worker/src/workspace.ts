import { lstat, mkdir, readFile, realpath, writeFile, readdir } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { PortableTask } from "@pi-lead-child/protocol";

// Fresh private tree for each segment. Do not resolve paths relative to the
// worker's checkout or let a modified symlink leak a file into the return patch.
export class SegmentWorkspace {
  private constructor(readonly root:string,private readonly files:PortableTask["files"]) {}

  static async create(directory:string,files:PortableTask["files"]) {
    if (!files || typeof files !== "object" || Array.isArray(files)) throw new Error("Invalid files");
    const names=Object.keys(files);
    if (!names.length || names.length>1000) throw new Error("Invalid file count");
    await mkdir(directory,{mode:0o700});
    const root=await realpath(directory);
    let total=0;
    for(const name of names) {
      const text=files[name]!;
      if (name.length>512 || /[\\\x00-\x1f\x7f]/.test(name) || name.split("/").some(s=>!s || s==="." || s===".." || s.toLowerCase()===".git")
          || typeof text!=="string" || text.includes("\0") || Buffer.byteLength(text)>524288 || (total+=Buffer.byteLength(text))>5242880)
        throw new Error("Invalid workspace input");
      const file=join(root,name);
      await mkdir(dirname(file),{recursive:true,mode:0o700});
      if (await realpath(dirname(file))!==dirname(file)) throw new Error("Unsafe directory");
      await writeFile(file,text,{flag:"wx",mode:0o600});
    }
    return new SegmentWorkspace(root,files);
  }

  async changes() {
    const changes:Record<string,string>=Object.create(null);
    let total=0;
    for (const [name,old] of Object.entries(this.files)) {
      const path=join(this.root,name), stat=await lstat(path);
      if (!stat.isFile() || stat.nlink!==1 || stat.size>524288 || await realpath(path)!==path) throw new Error("Invalid output path");
      const data=await readFile(path);
      const text=data.toString();
      if (data.includes(0) || !Buffer.from(text).equals(data)) throw new Error("Unsupported output");
      if (old===text) continue;
      if ((total+=data.length)>5242880) throw new Error("Output too large");
      changes[name]=text;
    }
    for (const file of await readdir(this.root,{withFileTypes:true,recursive:true})) {
      if (!file.isDirectory() && !Object.hasOwn(this.files,relative(this.root,join(file.parentPath,file.name))))
        throw new Error("New files need review");
    }
    return changes;
  }
}
