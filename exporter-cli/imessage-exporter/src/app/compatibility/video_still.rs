/*!
 Pictures of videos, made by the app that runs the exporter.

 The exporter cannot decode video, and the computers it runs on rarely have a
 program that can. With `--video-stills` it asks the calling app instead: one
 line of JSON on stdout per video, then it waits for one line on stdin.

 ```text
 VIDEO_STILL_JSON: {"source":"/path/to/IMG_1.MOV","output":"/export/attachments/1/7.jpeg"}
 ok
 ```

 Any other answer, or a closed stdin, means there is no picture.
*/

use std::{
    io::{BufRead, Write, stdin, stdout},
    path::Path,
};

use serde::Serialize;

const REQUEST_PREFIX: &str = "VIDEO_STILL_JSON: ";
const STILL_MADE: &str = "ok";

#[derive(Serialize)]
struct StillRequest<'a> {
    source: &'a Path,
    output: &'a Path,
}

/// Ask the calling app to write a picture of the video at `source` to
/// `output`, and wait until it has. Returns whether there is one.
pub(crate) fn request_video_still(source: &Path, output: &Path) -> bool {
    // No app is there to answer a test, which would wait on the terminal
    if cfg!(test) {
        return false;
    }
    ask(&mut stdout().lock(), &mut stdin().lock(), source, output)
}

fn ask(
    requests: &mut impl Write,
    answers: &mut impl BufRead,
    source: &Path,
    output: &Path,
) -> bool {
    // Fails for a path that is not Unicode, which JSON cannot carry
    let Ok(request) = serde_json::to_string(&StillRequest { source, output }) else {
        return false;
    };
    if writeln!(requests, "{REQUEST_PREFIX}{request}")
        .and_then(|()| requests.flush())
        .is_err()
    {
        return false;
    }

    let mut answer = String::new();
    answers.read_line(&mut answer).is_ok() && answer.trim() == STILL_MADE && output.is_file()
}

// MARK: Tests
#[cfg(test)]
mod tests {
    use std::{fs, path::Path};

    use super::ask;
    use crate::app::test_dir::unique_test_dir;

    #[test]
    fn asks_on_one_line_and_reads_one_answer() {
        let output = unique_test_dir("video-still").join("7.jpeg");
        fs::write(&output, b"jpeg").unwrap();
        let mut requests = Vec::new();
        let mut answers = &b"ok\r\nfailed\n"[..];

        assert!(ask(
            &mut requests,
            &mut answers,
            Path::new("a \"b\"\\c.mov"),
            &output
        ));

        let request = String::from_utf8(requests).unwrap();
        let json = request.strip_prefix("VIDEO_STILL_JSON: ").unwrap();
        assert_eq!(json.matches('\n').count(), 1);
        let parsed: serde_json::Value = serde_json::from_str(json).unwrap();
        assert_eq!(parsed["source"], "a \"b\"\\c.mov");
        assert_eq!(parsed["output"], output.to_str().unwrap());
        assert_eq!(answers, b"failed\n");
    }

    #[test]
    fn has_no_still_without_a_yes() {
        let output = unique_test_dir("video-still-no").join("7.jpeg");
        fs::write(&output, b"jpeg").unwrap();
        for answer in ["failed\n", "\n", ""] {
            assert!(!ask(
                &mut Vec::new(),
                &mut answer.as_bytes(),
                Path::new("a.mov"),
                &output
            ));
        }
    }

    #[test]
    fn does_not_trust_a_yes_without_a_file() {
        let output = unique_test_dir("video-still-lie").join("7.jpeg");
        assert!(!ask(
            &mut Vec::new(),
            &mut &b"ok\n"[..],
            Path::new("a.mov"),
            &output
        ));
    }
}
