//! The font catalog on the addon's surface. `src/main/fonts/catalog.ts` is the
//! one adapter that calls it; the reader is `sfnt`, the rest `catalog`.
#![cfg_attr(test, allow(dead_code))] // Only called through NAPI in production.
mod catalog;
mod sfnt;
#[cfg(test)]
mod synthetic;

use std::sync::Arc;

use napi::bindgen_prelude::{Buffer, Either, Uint32Array};
use napi_derive::napi;

use sfnt::Weight;

/// `FaceIndexEntry` in src/shared/fonts/types.ts.
#[napi(object, object_from_js = false, use_nullable = true)]
pub struct FontFace {
    pub families: Vec<String>,
    #[napi(ts_type = "number | [number, number]")]
    pub weight: Either<f64, Vec<f64>>,
    pub italic: bool,
    #[napi(ts_type = "'project' | 'system'")]
    pub source: &'static str,
    pub sha256: String,
    pub size: f64,
    pub ttc_index: Option<u32>,
}

/// `FontIndex` in src/shared/fonts/types.ts.
#[napi(object, object_from_js = false)]
pub struct FontIndex {
    pub revision: u32,
    pub complete: bool,
    pub faces: Vec<FontFace>,
}

#[napi(object, object_from_js = false, use_nullable = true)]
pub struct FontFaceFile {
    pub file: String,
    pub ttc_index: Option<u32>,
}

/// See `catalog::Catalog`. The scans and the reads run on the blocking pool.
#[napi]
pub struct FontCatalog {
    catalog: Arc<catalog::Catalog>,
}

#[napi]
impl FontCatalog {
    #[napi(constructor)]
    pub fn new(system_dirs: Vec<String>, record_file: Option<String>, generation: String) -> Self {
        let record_file = record_file.map(Into::into);
        Self {
            catalog: Arc::new(catalog::Catalog::new(system_dirs, record_file, generation)),
        }
    }

    #[napi]
    pub async fn scan_system(&self) -> napi::Result<()> {
        let catalog = self.catalog.clone();
        blocking(move || catalog.scan_system()).await
    }

    #[napi]
    pub fn set_project_dir(&self, dir: Option<String>) {
        self.catalog.set_project_dir(dir);
    }

    #[napi]
    pub async fn rescan_project(&self) -> napi::Result<()> {
        let catalog = self.catalog.clone();
        blocking(move || catalog.rescan_project()).await
    }

    /// The `revision` of `index`, without its faces.
    #[napi]
    pub fn revision(&self) -> u32 {
        self.catalog.revision()
    }

    #[napi]
    pub fn index(&self) -> FontIndex {
        let index = self.catalog.index();
        let faces = |entries: Vec<catalog::Entry>, source| {
            entries.into_iter().map(move |entry| FontFace {
                families: entry.face.identity.families,
                weight: match entry.face.identity.weight {
                    Weight::One(weight) => Either::A(weight),
                    Weight::Range(range) => Either::B(range.to_vec()),
                },
                italic: entry.face.identity.italic,
                source,
                sha256: entry.face.sha256,
                size: entry.size as f64,
                ttc_index: entry.face.ttc_index,
            })
        };
        FontIndex {
            revision: index.revision,
            complete: index.complete,
            faces: faces(index.project, "project")
                .chain(faces(index.system, "system"))
                .collect(),
        }
    }

    #[napi]
    pub fn face_file(&self, sha256: String) -> Option<FontFaceFile> {
        let entry = self.catalog.face_file(&sha256)?;
        Some(FontFaceFile {
            file: entry.path,
            ttc_index: entry.face.ttc_index,
        })
    }

    #[napi]
    pub async fn face_bytes(&self, sha256: String) -> napi::Result<Option<Buffer>> {
        let catalog = self.catalog.clone();
        let bytes = blocking(move || catalog.face_bytes(&sha256)).await?;
        Ok(bytes.map(Into::into))
    }

    /// Sorted, merged, inclusive `start, end` pairs of code points.
    #[napi]
    pub async fn face_coverage(&self, sha256: String) -> napi::Result<Option<Uint32Array>> {
        let catalog = self.catalog.clone();
        let ranges = blocking(move || catalog.face_coverage(&sha256)).await?;
        Ok(ranges.map(Into::into))
    }
}

/// Every family name in the font file at `path`; empty when it cannot be read.
#[napi]
pub async fn font_file_families(path: String) -> napi::Result<Vec<String>> {
    blocking(move || catalog::file_families(&path)).await
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> napi::Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| napi::Error::from_reason(error.to_string()))
}
