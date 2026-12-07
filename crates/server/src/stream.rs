use cpa_core::usage::Tokens;

const OBSERVATION_LIMIT: usize = 1024 * 1024;

// Observe usage without buffering, decoding, or rewriting the forwarded bytes.
pub struct Observer {
    pub tokens: Tokens,
    sse: bool,
    line: Vec<u8>,
    data: Vec<u8>,
    skip_line: bool,
    skip_event: bool,
}

impl Observer {
    pub fn new(sse: bool) -> Self {
        Self {
            tokens: Tokens::default(),
            sse,
            line: vec![],
            data: vec![],
            skip_line: false,
            skip_event: false,
        }
    }

    pub fn feed(&mut self, bytes: &[u8]) {
        if !self.sse {
            if self.data.len().saturating_add(bytes.len()) <= OBSERVATION_LIMIT && !self.skip_event
            {
                self.data.extend(bytes);
            } else {
                self.data.clear();
                self.skip_event = true;
            }
            return;
        }
        for byte in bytes {
            if *byte == b'\n' {
                if !self.skip_line {
                    self.process_line();
                }
                self.line.clear();
                self.skip_line = false;
            } else if !self.skip_line {
                if self.line.len() < OBSERVATION_LIMIT {
                    self.line.push(*byte);
                } else {
                    self.line.clear();
                    self.skip_line = true;
                    self.skip_event = true;
                    self.data.clear();
                }
            }
        }
    }

    fn process_line(&mut self) {
        let line = self.line.strip_suffix(b"\r").unwrap_or(&self.line);
        if line.is_empty() {
            if !self.skip_event {
                self.observe();
            }
            self.data.clear();
            self.skip_event = false;
        } else if let Some(data) = line.strip_prefix(b"data:") {
            let data = data.strip_prefix(b" ").unwrap_or(data);
            if !self.skip_event
                && self.data.len().saturating_add(data.len() + 1) <= OBSERVATION_LIMIT
            {
                self.data.extend_from_slice(data);
                self.data.push(b'\n');
            } else {
                self.data.clear();
                self.skip_event = true;
            }
        }
    }

    fn observe(&mut self) {
        if let Ok(value) = serde_json::from_slice(&self.data) {
            self.tokens.observe(&value);
        }
    }

    pub fn finish(&mut self) {
        if self.sse && !self.line.is_empty() && !self.skip_line {
            self.process_line();
        }
        if !self.skip_event {
            self.observe();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sse_usage_survives_every_byte_boundary_and_multiline_events() {
        let bytes = b"event: message\r\ndata: {\"usage\":\r\ndata: {\"prompt_tokens\":7,\"completion_tokens\":3,\"total_tokens\":10}}\r\n\r\ndata: [DONE]\n\n";
        for split in 0..=bytes.len() {
            let mut observer = Observer::new(true);
            observer.feed(&bytes[..split]);
            observer.feed(&bytes[split..]);
            observer.finish();
            assert_eq!(observer.tokens.total, Some(10), "split {split}");
        }
    }

    #[test]
    fn oversized_events_are_discarded_and_next_event_can_be_observed() {
        let mut observer = Observer::new(true);
        observer.feed(&vec![b'a'; OBSERVATION_LIMIT + 1]);
        observer.feed(b"\n\ndata: {\"usage\":{\"total_tokens\":9}}\n\n");
        assert_eq!(observer.tokens.total, Some(9));
        assert!(observer.line.len() <= OBSERVATION_LIMIT);
    }
}
