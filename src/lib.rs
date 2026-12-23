//! The engine as the web page uses it: text in, JSON out.
//!
//! JavaScript counts characters in UTF-16 units and Rust counts bytes. Every
//! position that crosses over is in UTF-16 units.

use neoburglish::{Choice, Engine, Habits, Model, Person, Segment, Suggestion};
use std::fmt::Write;

pub struct Page {
    engine: Engine,
    everyone: Habits,
    person: Person,
}

impl Page {
    /// `person` is what `learn` returned last time, or empty.
    pub fn open(model: &[u8], person: &str) -> Result<Self, String> {
        let model = Model::from_bytes(model).map_err(|e| e.to_string())?;
        let mut page = Self {
            engine: Engine::new(model),
            everyone: Habits::learned(),
            person: Person::from_text(person)?,
        };
        page.adapt();
        Ok(page)
    }

    fn adapt(&mut self) {
        self.engine.set_habits(self.person.habits(&self.everyone));
    }

    /// The best readings of `input` around the words in `fixed`, as
    /// `{"readings": [[{"text", "start", "end", "gap"}]], "sure": [0.9]}`.
    /// `gap` means a space comes before the word.
    pub fn read(&self, input: &str, fixed: &str, limit: usize) -> String {
        let fixed = words(input, fixed);
        let (readings, sure) = self.engine.check_around(input, &fixed, limit);
        let mut out = String::from("{\"readings\":[");
        for (i, reading) in readings.iter().enumerate() {
            out.push_str(if i > 0 { ",[" } else { "[" });
            let mut rest = reading.text.as_str();
            for (i, word) in reading.segments.iter().enumerate() {
                let gap = !rest.starts_with(&word.text);
                rest = &rest[usize::from(gap) + word.text.len()..];
                out.push_str(if i > 0 { ",{\"text\":" } else { "{\"text\":" });
                push_json(&mut out, &word.text);
                let start = units(&input[..word.source.start]);
                let end = start + units(&input[word.source.clone()]);
                let _ = write!(out, ",\"start\":{start},\"end\":{end},\"gap\":{gap}}}");
            }
            out.push(']');
        }
        out.push_str("],\"sure\":[");
        for (i, sure) in sure.iter().enumerate() {
            let comma = if i > 0 { "," } else { "" };
            let _ = write!(out, "{comma}{sure:.2}");
        }
        out.push_str("]}");
        out
    }

    /// Goes by all that was learned so far, which can be more than was learned
    /// here. `person` is as for `open`.
    pub fn adopt(&mut self, person: &str) -> Result<(), String> {
        let person = Person::from_text(person)?;
        if person != self.person {
            self.person = person;
            self.adapt();
        }
        Ok(())
    }

    /// Changes which words the writer has chosen before, one on each line:
    /// `<word before><tab><letters typed><tab><word>`.
    pub fn prefer(&mut self, choices: &str) {
        let choices: Vec<Choice> = choices.lines().filter_map(choice).collect();
        self.engine.set_choices(&choices);
    }

    /// Learns from a message and the reading its writer accepted. Returns
    /// everything learned so far, to be kept for the next visit.
    pub fn learn(&mut self, input: &str, accepted: &str) -> String {
        let accepted = Suggestion {
            segments: words(input, accepted),
            ..Suggestion::default()
        };
        self.person.confirm(&self.engine, input, &accepted);
        self.adapt();
        self.person.to_text()
    }
}

/// Words chosen on the page: one `<start><tab><end><tab><text>` on each line.
/// Leaves out any that don't fit the input.
fn words(input: &str, lines: &str) -> Vec<Segment> {
    lines
        .lines()
        .filter_map(|line| {
            let mut parts = line.splitn(3, '\t');
            let start = position(input, parts.next()?.parse().ok()?)?;
            let end = position(input, parts.next()?.parse().ok()?)?;
            let text = parts.next()?.to_owned();
            (start < end).then_some(Segment {
                text,
                source: start..end,
            })
        })
        .collect()
}

fn choice(line: &str) -> Option<Choice> {
    let (before, rest) = line.split_once('\t')?;
    let (latin, text) = rest.split_once('\t')?;
    (!latin.is_empty() && !text.is_empty()).then(|| Choice {
        before: before.to_owned(),
        latin: latin.to_owned(),
        text: text.to_owned(),
    })
}

fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Where in `input` the character at this many UTF-16 units starts.
fn position(input: &str, wanted: usize) -> Option<usize> {
    let mut before = 0;
    for (at, c) in input.char_indices() {
        if before >= wanted {
            return (before == wanted).then_some(at);
        }
        before += c.len_utf16();
    }
    (before == wanted).then_some(input.len())
}

fn push_json(out: &mut String, text: &str) {
    out.push('"');
    for c in text.chars() {
        match c {
            '"' | '\\' => {
                out.push('\\');
                out.push(c);
            }
            c if c < ' ' => {
                let _ = write!(out, "\\u{:04x}", u32::from(c));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// What JavaScript calls. It gets memory from `take`, fills it, and hands it
/// over with the call. The answer's length is returned and `answer` says where
/// it is; it stays there until the next call.
#[cfg(target_arch = "wasm32")]
mod exports {
    use super::Page;
    use std::cell::RefCell;

    thread_local! {
        static PAGE: RefCell<Option<Page>> = const { RefCell::new(None) };
        static ANSWER: RefCell<String> = const { RefCell::new(String::new()) };
    }

    fn reply(text: String) -> usize {
        let length = text.len();
        ANSWER.set(text);
        length
    }

    /// # Safety
    /// `at` must come from `take(length)` and be handed over only once.
    unsafe fn bytes(at: *mut u8, length: usize) -> Vec<u8> {
        unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(at, length)) }.into_vec()
    }

    /// # Safety
    /// As for `bytes`.
    unsafe fn text(at: *mut u8, length: usize) -> String {
        String::from_utf8(unsafe { bytes(at, length) }).unwrap_or_default()
    }

    #[unsafe(no_mangle)]
    extern "C" fn take(length: usize) -> *mut u8 {
        Box::into_raw(vec![0u8; length].into_boxed_slice()).cast()
    }

    #[unsafe(no_mangle)]
    extern "C" fn answer() -> *const u8 {
        ANSWER.with_borrow(|a| a.as_ptr())
    }

    /// Answers with what went wrong, or nothing.
    #[unsafe(no_mangle)]
    unsafe extern "C" fn open(
        model: *mut u8,
        model_length: usize,
        person: *mut u8,
        person_length: usize,
    ) -> usize {
        let (model, person) = unsafe { (bytes(model, model_length), text(person, person_length)) };
        match Page::open(&model, &person) {
            Ok(page) => {
                PAGE.set(Some(page));
                reply(String::new())
            }
            Err(e) => reply(e),
        }
    }

    #[unsafe(no_mangle)]
    unsafe extern "C" fn read(
        input: *mut u8,
        input_length: usize,
        fixed: *mut u8,
        fixed_length: usize,
        limit: usize,
    ) -> usize {
        let (input, fixed) = unsafe { (text(input, input_length), text(fixed, fixed_length)) };
        reply(PAGE.with_borrow(|page| match page {
            Some(page) => page.read(&input, &fixed, limit),
            None => String::new(),
        }))
    }

    /// Answers like `open`.
    #[unsafe(no_mangle)]
    unsafe extern "C" fn adopt(person: *mut u8, length: usize) -> usize {
        let person = unsafe { text(person, length) };
        let done = PAGE.with_borrow_mut(|page| match page {
            Some(page) => page.adopt(&person),
            None => Ok(()),
        });
        reply(done.err().unwrap_or_default())
    }

    #[unsafe(no_mangle)]
    unsafe extern "C" fn prefer(choices: *mut u8, length: usize) -> usize {
        let choices = unsafe { text(choices, length) };
        PAGE.with_borrow_mut(|page| {
            if let Some(page) = page {
                page.prefer(&choices);
            }
        });
        reply(String::new())
    }

    #[unsafe(no_mangle)]
    unsafe extern "C" fn learn(
        input: *mut u8,
        input_length: usize,
        accepted: *mut u8,
        accepted_length: usize,
    ) -> usize {
        let (input, accepted) =
            unsafe { (text(input, input_length), text(accepted, accepted_length)) };
        reply(PAGE.with_borrow_mut(|page| match page {
            Some(page) => page.learn(&input, &accepted),
            None => String::new(),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use neoburglish::Options;

    #[test]
    fn learning_adds_to_what_was_learned_elsewhere() {
        let everyone = Habits::from_text("onset\tန\tn:0\nending\tအေ\tay:0").unwrap();
        let page = || Page {
            engine: Engine::with_habits(Model::default(), everyone.clone(), Options::default()),
            everyone: everyone.clone(),
            person: Person::default(),
        };
        let (mut one, mut other) = (page(), page());
        let first = one.learn("nay", "0\t3\tနေ");
        assert!(first.contains("\tn:1.0\n"), "{first}");
        other.adopt(&first).unwrap();
        let both = other.learn("nay", "0\t3\tနေ");
        assert!(both.contains("\tn:2.0\n"), "{both}");
        // It goes by what it is given, also if that is less.
        other.adopt("").unwrap();
        assert_eq!(other.learn("nay", "0\t3\tနေ"), first);
        // What can't be read changes nothing.
        assert!(other.adopt("nonsense").is_err());
        assert_eq!(other.person.to_text(), first);
    }

    #[test]
    fn positions_count_utf16_units() {
        let input = "a😀က b";
        assert_eq!(position(input, 0), Some(0));
        assert_eq!(position(input, 1), Some(1));
        assert_eq!(position(input, 2), None); // inside the emoji
        assert_eq!(position(input, 3), Some(5));
        assert_eq!(position(input, 6), Some(input.len()));
        assert_eq!(position(input, 7), None);
        assert_eq!(units(input), 6);
    }

    #[test]
    fn words_that_do_not_fit_are_left_out() {
        let lines = "0\t3\tနေ\n4\t99\tx\n3\t3\ty\nnonsense\n4\t7\tလား";
        let found = words("nay lar", lines);
        let texts: Vec<_> = found.iter().map(|w| w.text.as_str()).collect();
        assert_eq!(texts, ["နေ", "လား"]);
        assert_eq!(found[1].source, 4..7);
    }

    #[test]
    fn choices_are_read_from_lines() {
        let read = choice("စိန်\thtet\tထက်").unwrap();
        assert_eq!(
            (&*read.before, &*read.latin, &*read.text),
            ("စိန်", "htet", "ထက်")
        );
        assert_eq!(choice("\ttan\tတန်").unwrap().before, "");
        assert!(
            ["", "htet\tထက်", "စိန်\thtet\t"]
                .iter()
                .all(|x| choice(x).is_none())
        );
    }

    #[test]
    fn json_is_escaped() {
        let mut out = String::new();
        push_json(&mut out, "a\"\\\n\u{1}က");
        assert_eq!(out, "\"a\\\"\\\\\\u000a\\u0001က\"");
    }
}
