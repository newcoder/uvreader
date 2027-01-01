fn main() {
    println!("cargo:rerun-if-changed=ebookcraft.rc");
    println!("cargo:rerun-if-changed=../../assets/ebookcraft.ico");
    embed_resource::compile("ebookcraft.rc", embed_resource::NONE)
        .manifest_optional()
        .expect("embed EbookCraft Windows resources");
}
