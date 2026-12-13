use scraper::{Html, Selector};
use sha2::{Digest, Sha256};
use std::{fs, path::Path};

fn main() {
    let root = Path::new("../web/dist-live");
    println!("cargo::rerun-if-changed=../web/dist-live");
    println!("cargo::rerun-if-changed=migrations");
    let html = fs::read_to_string(root.join("live.html"))
        .expect("Run npm run build:live before compiling Hive");
    let document = Html::parse_document(&html);
    let mut hash = Sha256::new();
    hash.update(html.as_bytes());
    for (selector, attr) in [
        ("script[type=module]", "src"),
        ("link[rel=stylesheet]", "href"),
    ] {
        let parsed = Selector::parse(selector).unwrap();
        let mut count = 0;
        for node in document.select(&parsed) {
            let path = node
                .value()
                .attr(attr)
                .expect("Embedded asset reference missing");
            assert!(
                path.starts_with("/assets/")
                    && !path.contains("..")
                    && !path.contains(['?', '#', '\\']),
                "Embedded assets must be local /assets paths"
            );
            let bytes =
                fs::read(root.join(&path[1..])).expect("Referenced embedded asset is missing");
            assert!(!bytes.is_empty(), "Referenced embedded asset is empty");
            hash.update(path.as_bytes());
            hash.update(bytes);
            count += 1;
        }
        assert!(count > 0, "Live UI must include its module and stylesheet");
    }
    let build = hash
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    println!("cargo::rustc-env=HIVE_UI_BUILD={build}");
}
