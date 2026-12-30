use std::{
    fs::{create_dir_all, remove_file, write},
    path::PathBuf,
};

use imessage_database::{
    message_types::handwriting::HandwrittenMessage,
    tables::{
        attachment::{Attachment, MediaType},
        messages::Message,
    },
};

use crate::app::{
    compatibility::{
        backup::decrypt_file,
        converters::{
            audio::audio_copy_convert,
            common::{copy_raw, update_file_metadata},
            image::image_copy_convert,
            sticker::sticker_copy_convert,
            video::video_copy_convert,
        },
        error::ConversionError,
        models::{AudioConverter, Converter, HardwareEncoder, ImageConverter, VideoConverter},
        video_still::request_video_still,
    },
    runtime::Config,
};

use super::{
    mode::AttachmentManagerMode,
    plan::{ExportFile, Plan},
    target::AttachmentTarget,
};

// MARK: Manager
#[derive(Debug, PartialEq, Eq, Default)]
pub struct AttachmentManager {
    pub mode: AttachmentManagerMode,
    pub image_converter: Option<ImageConverter>,
    pub audio_converter: Option<AudioConverter>,
    pub video_converter: Option<VideoConverter>,
    hardware_encoder: Option<HardwareEncoder>,
}

impl AttachmentManager {
    pub fn from(mode: AttachmentManagerMode) -> Self {
        AttachmentManager {
            mode,
            image_converter: ImageConverter::determine(),
            audio_converter: AudioConverter::determine(),
            video_converter: VideoConverter::determine(),
            hardware_encoder: HardwareEncoder::detect(),
        }
    }
}

impl AttachmentManager {
    pub(crate) fn diagnostic(&self) {
        println!("Detected converters:");

        if let Some(converter) = &self.image_converter {
            println!("    Image converter: {converter}");
        } else {
            println!("    Image converter: None");
        }

        if let Some(converter) = &self.audio_converter {
            println!("    Audio converter: {converter}");
        } else {
            println!("    Audio converter: None");
        }

        if let Some(converter) = &self.video_converter {
            println!("    Video converter: {converter}");
        } else {
            println!("    Video converter: None");
        }
    }

    // MARK: Handwriting
    /// Write a handwriting message as SVG when attachment output is enabled.
    pub fn handle_handwriting(
        &self,
        message: &Message,
        handwriting: &HandwrittenMessage,
        config: &Config,
    ) -> Option<PathBuf> {
        if !matches!(self.mode, AttachmentManagerMode::Disabled) {
            // Create a path to copy the file to
            let mut to = config.attachment_path();

            // Add the subdirectory
            let sub_dir = config.conversation_attachment_path(message.chat_rowid());
            to.push(sub_dir);

            // Each handwriting payload has a unique ID.
            to.push(&handwriting.id);

            // Set the new file's extension to svg
            to.set_extension("svg");
            if to.exists() {
                return Some(to);
            }

            // Ensure the directory tree exists
            if let Some(folder) = to.parent()
                && !folder.exists()
                && let Err(why) = create_dir_all(folder)
            {
                eprintln!("Unable to create {}: {why}", folder.display());
            }

            // Attempt the svg render
            if let Err(why) = write(&to, handwriting.render_svg()) {
                eprintln!("Unable to write to {}: {why}", to.display());
            }

            // Update file metadata
            update_file_metadata(&to, &to, message, config);

            return Some(to);
        }
        None
    }

    // MARK: Files
    /// Decide what to do for an attachment without performing any decryption or
    /// conversion.
    ///
    /// Check the returned [`Plan`] for reusable output before calling
    /// [`execute`](Self::execute), and suppress conversion progress when reusing it.
    pub(crate) fn plan<'a>(
        &self,
        message: &Message,
        attachment: &'a Attachment,
        config: &Config,
    ) -> Result<Plan<'a>, ConversionError> {
        if matches!(self.mode, AttachmentManagerMode::Disabled) {
            return Ok(Plan::Skip);
        }

        let Some(target) = AttachmentTarget::resolve(message, attachment, config) else {
            return Err(ConversionError::UnresolvedPath {
                transfer_name: attachment.transfer_name.clone(),
            });
        };

        // Check for output on disk because a fresh attachment row is loaded
        // for each reference.
        let existing = if wants_video_still(attachment, config) {
            Some(still_file(&target, attachment)).filter(|file| file.path.exists())
        } else {
            target.existing_copy(attachment)
        };
        if let Some(file) = existing {
            return Ok(Plan::Reuse(file));
        }

        Ok(Plan::Process { target })
    }

    /// Carry out a [`Plan`]. Return `None` for [`Plan::Skip`]; in that case,
    /// use the source file in the export.
    pub(crate) fn execute<'a>(
        &self,
        plan: Plan<'a>,
        message: &Message,
        attachment: &'a Attachment,
        config: &Config,
    ) -> Result<Option<ExportFile<'a>>, ConversionError> {
        match plan {
            Plan::Skip => Ok(None),
            Plan::Reuse(file) => Ok(Some(file)),
            Plan::Process { target } => {
                self.process(message, attachment, config, &target).map(Some)
            }
        }
    }

    /// Decrypt (when needed), copy or convert, and write the attachment to the
    /// resolved `target`.
    fn process<'a>(
        &self,
        message: &Message,
        attachment: &'a Attachment,
        config: &Config,
        target: &AttachmentTarget<'a>,
    ) -> Result<ExportFile<'a>, ConversionError> {
        // The working source; `target.source()` is retained for metadata below
        let mut from = target.source().to_path_buf();
        let mut is_temp = false;

        // Handle encrypted files from iOS backups
        if let Some(backup) = &config.data_source.backup {
            // We shouldn't get here without an encrypted backup, but just in case, validate it
            if backup.is_encrypted() {
                match decrypt_file(backup, &from) {
                    Ok(decrypted_path) => {
                        // Use the decrypted file; it is temporary, so remove it later
                        from = decrypted_path;
                        is_temp = true;
                    }
                    Err(why) => {
                        return Err(ConversionError::DecryptFailed {
                            path: from,
                            source: why,
                        });
                    }
                }
            }
        }

        // Ensure the file exists at the specified location
        if !from.exists() {
            return Err(ConversionError::NotFound { path: from });
        }

        if wants_video_still(attachment, config) {
            let file = still_file(target, attachment);
            let made = request_video_still(&from, &file.path);
            if made {
                update_file_metadata(target.source(), &file.path, message, config);
            }
            if is_temp && let Err(why) = remove_file(&from) {
                eprintln!("Unable to remove encrypted file {}: {why}", from.display());
            }
            return if made {
                Ok(file)
            } else {
                Err(ConversionError::NoVideoStill {
                    path: target.source().to_path_buf(),
                })
            };
        }

        // Target path with the source extension; the converters reassign this to
        // their output path on success and fall back to it on failure.
        let mut to = target.raw_path(attachment);

        // If we convert the attachment, we need to update the media type
        let mut new_media_type: Option<MediaType> = None;

        let mime_type = attachment.mime_type();
        match mime_type {
            MediaType::Image(_) => match self.mode {
                AttachmentManagerMode::Basic | AttachmentManagerMode::Full => {
                    match &self.image_converter {
                        Some(converter) => {
                            if attachment.is_sticker {
                                new_media_type = sticker_copy_convert(
                                    &from,
                                    &mut to,
                                    converter,
                                    self.video_converter.as_ref(),
                                    &mime_type,
                                );
                            } else {
                                new_media_type =
                                    image_copy_convert(&from, &mut to, converter, &mime_type);
                            }
                        }
                        None => copy_raw(&from, &to),
                    }
                }
                AttachmentManagerMode::Clone => copy_raw(&from, &to),
                AttachmentManagerMode::Disabled => unreachable!(),
            },
            MediaType::Video(_) => match self.mode {
                AttachmentManagerMode::Full => match &self.video_converter {
                    Some(converter) => {
                        new_media_type = video_copy_convert(
                            &from,
                            &mut to,
                            converter,
                            &self.hardware_encoder,
                            &mime_type,
                        );
                    }
                    None => copy_raw(&from, &to),
                },
                AttachmentManagerMode::Clone | AttachmentManagerMode::Basic => {
                    copy_raw(&from, &to);
                }
                AttachmentManagerMode::Disabled => unreachable!(),
            },
            MediaType::Audio(_) => match self.mode {
                AttachmentManagerMode::Full => match &self.audio_converter {
                    Some(converter) => {
                        new_media_type = audio_copy_convert(&from, &mut to, converter, &mime_type);
                    }
                    None => copy_raw(&from, &to),
                },
                AttachmentManagerMode::Clone | AttachmentManagerMode::Basic => {
                    copy_raw(&from, &to);
                }
                AttachmentManagerMode::Disabled => unreachable!(),
            },
            _ => copy_raw(&from, &to),
        }

        // Update file metadata; a decrypted file takes the original's metadata
        if is_temp {
            update_file_metadata(target.source(), &to, message, config);
        } else {
            update_file_metadata(&from, &to, message, config);
        }

        let file = ExportFile {
            path: to,
            media_type: new_media_type.unwrap_or(mime_type),
            name: target.name(),
        };

        // Remove the temporary file used for decryption, if it exists
        if is_temp && let Err(why) = remove_file(&from) {
            eprintln!("Unable to remove encrypted file {}: {why}", from.display());
        }

        Ok(file)
    }
}

// MARK: Video stills
/// Whether this attachment is exported as a picture of the video it is.
///
/// Live Photo sequences use a video MIME type but are small, so they are copied
/// like any other file. Some rows have no MIME type; those go by file name.
pub(crate) fn wants_video_still(attachment: &Attachment, config: &Config) -> bool {
    config.options.video_stills
        && match attachment.mime_type() {
            MediaType::Video(ext) => !ext.eq_ignore_ascii_case("heics"),
            MediaType::Unknown => attachment.extension().is_some_and(|ext| {
                ["mov", "mp4", "m4v", "3gp"]
                    .iter()
                    .any(|video| ext.eq_ignore_ascii_case(video))
            }),
            _ => false,
        }
}

/// The picture a video is exported as: `<rowid>.jpeg`, beside the photos.
fn still_file<'a>(target: &AttachmentTarget<'a>, attachment: &Attachment) -> ExportFile<'a> {
    ExportFile {
        path: target.raw_path(attachment).with_extension("jpeg"),
        media_type: MediaType::Image("jpeg"),
        name: target.name(),
    }
}

#[cfg(test)]
mod video_stills_tests {
    use std::{fs, path::PathBuf};

    use crate::{
        Config, Options,
        app::{
            compatibility::{
                attachment_manager::{AttachmentManager, AttachmentManagerMode, Plan},
                error::ConversionError,
            },
            export_type::ExportType,
            test_dir::unique_test_dir,
        },
    };
    use imessage_database::tables::attachment::{Attachment, MediaType};

    fn config(video_stills: bool) -> Config {
        let mut options = Options::fake_options(ExportType::Txt);
        options.attachment_manager = AttachmentManager::from(AttachmentManagerMode::Clone);
        options.video_stills = video_stills;
        options.export_path = unique_test_dir("video-stills-export");
        Config::fake_app(options)
    }

    fn attachment(mime_type: Option<&str>, file_name: &str) -> Attachment {
        let source = unique_test_dir("video-stills-source").join(file_name);
        fs::write(&source, b"attachment bytes").unwrap();

        let mut attachment = Config::fake_attachment();
        attachment.rowid = 7;
        attachment.filename = Some(source.to_string_lossy().into_owned());
        attachment.mime_type = mime_type.map(str::to_string);
        attachment.uti = None;
        attachment.transfer_name = Some(file_name.to_string());
        attachment
    }

    /// Run one attachment through the manager and report where it was copied.
    /// No app answers in a test, so every request for a still fails.
    fn export(
        config: &Config,
        attachment: &Attachment,
    ) -> Result<Option<PathBuf>, ConversionError> {
        let message = Config::fake_message();
        let manager = &config.options.attachment_manager;
        let plan = manager.plan(&message, attachment, config)?;
        let file = manager.execute(plan, &message, attachment, config)?;
        Ok(file.map(|file| file.path))
    }

    fn assert_copied(video_stills: bool, mime_type: &str, file_name: &str) {
        let copied = export(
            &config(video_stills),
            &attachment(Some(mime_type), file_name),
        )
        .unwrap()
        .expect("attachment should have been copied");
        assert_eq!(fs::read(&copied).unwrap(), b"attachment bytes");
        assert_eq!(
            copied.extension().and_then(|ext| ext.to_str()),
            file_name.rsplit('.').next()
        );
    }

    fn still_path(config: &Config) -> PathBuf {
        config
            .attachment_path()
            .join(config.conversation_attachment_path(Config::fake_message().chat_rowid()))
            .join("7.jpeg")
    }

    #[test]
    fn videos_are_copied_by_default() {
        assert_copied(false, "video/quicktime", "clip.mov");
        assert_copied(false, "video/mp4", "clip.mp4");
    }

    #[test]
    fn a_video_without_a_still_is_left_out() {
        for (mime_type, file_name) in [
            (Some("video/quicktime"), "clip.mov"),
            (Some("video/mp4"), "clip.mp4"),
            (Some("video/x-m4v"), "clip.m4v"),
            (None, "clip.MOV"),
        ] {
            let config = config(true);
            let result = export(&config, &attachment(mime_type, file_name));
            assert!(matches!(result, Err(ConversionError::NoVideoStill { .. })));

            let left_behind = still_path(&config)
                .parent()
                .and_then(|dir| fs::read_dir(dir).ok())
                .map_or(0, Iterator::count);
            assert_eq!(left_behind, 0, "{file_name}");
        }
    }

    #[test]
    fn a_second_reference_reuses_the_still() {
        let config = config(true);
        let still = still_path(&config);
        fs::create_dir_all(still.parent().unwrap()).unwrap();
        fs::write(&still, b"jpeg").unwrap();

        let attachment = attachment(Some("video/quicktime"), "clip.mov");
        let plan = config
            .options
            .attachment_manager
            .plan(&Config::fake_message(), &attachment, &config)
            .unwrap();
        let Plan::Reuse(file) = plan else {
            panic!("the still should have been reused");
        };
        assert_eq!(file.path, still);
        assert_eq!(file.media_type, MediaType::Image("jpeg"));
    }

    #[test]
    fn everything_else_is_copied() {
        assert_copied(true, "image/jpeg", "photo.jpg");
        assert_copied(true, "image/gif", "reaction.gif");
        assert_copied(true, "audio/x-m4a", "voice.m4a");
        assert_copied(true, "application/pdf", "form.pdf");
        assert_copied(true, "text/vcard", "friend.vcf");
        assert_copied(true, "video/heics", "live.heics");
    }
}
