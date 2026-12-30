/*!
 Defines routines for how attachments should be handled.
*/

mod manager;
mod mode;
mod plan;
mod target;

pub use manager::AttachmentManager;
pub(crate) use manager::wants_video_still;
pub use mode::AttachmentManagerMode;
pub(crate) use plan::{ExportFile, Plan};
