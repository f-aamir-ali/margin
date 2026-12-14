//! Spelling suggestions on right-click.
//!
//! Margin draws its own context menu in the page. WebView2 doesn't give a page the spelling
//! suggestions (its suggestion items have blank labels), so the suggestions come from the Windows
//! spell checker, which runs on this PC and sends nothing anywhere. A right-click on a word that
//! WebView2 flags is handled here and the page is told so (`spelling`); the page asks
//! `spell_suggest` for the word under the pointer and draws the suggestions in its menu. Only when
//! there is no Windows spell checker for the language is the native menu shown for that word,
//! trimmed to the spelling and editing items. Every other right-click is handled here (no native
//! menu) and the page draws its own.

use std::cell::RefCell;

use serde::Serialize;
use tauri::{Emitter, WebviewWindow};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2_11, ICoreWebView2ContextMenuItemCollection,
    ICoreWebView2ContextMenuRequestedEventArgs,
};
use webview2_com::{ContextMenuRequestedEventHandler, take_pwstr};
use windows::Win32::Globalization::{
    GetUserDefaultLocaleName, ISpellChecker, ISpellCheckerFactory, ISpellingError,
    SpellCheckerFactory,
};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, CoCreateInstance,
};
use windows::core::{HSTRING, Interface, PWSTR};

/// Sent for every right-click so the page knows what to draw.
const ROUTE: &str = "context-menu-route";
/// Replacements listed for a misspelled word (the page shows at most this many).
const MAX_SUGGESTIONS: usize = 5;
/// Longer strings are not words, so they are not sent to the spell checker.
const MAX_WORD_CHARS: usize = 64;

/// Native items that make no sense in a notepad (browser navigation, printing, developer tools).
const DROPPED: [&str; 18] = [
    "back",
    "forward",
    "reload",
    "saveAs",
    "print",
    "createQrCode",
    "inspectElement",
    "emoji",
    "share",
    "webCapture",
    "openLinkInNewWindow",
    "saveLinkAs",
    "copyLinkLocation",
    "saveImageAs",
    "copyImage",
    "copyImageLocation",
    "openLinkInProfile",
    "openLinkInNewTab",
];

thread_local! {
    /// The Windows spell checker of the window's thread, made on first use. `Some(None)` means
    /// Windows has no spell checker for the user's language or for English.
    static SPELLER: RefCell<Option<Option<ISpellChecker>>> = const { RefCell::new(None) };
}

/// What the page is told about a right-click.
#[derive(Clone, Copy, Serialize)]
struct Route {
    /// The native menu shows, so the page draws nothing.
    native: bool,
    /// WebView2 flags the word under the pointer as misspelled.
    spelling: bool,
}

/// The answer to `spell_suggest`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Spelling {
    misspelled: bool,
    suggestions: Vec<String>,
}

impl Spelling {
    fn none() -> Self {
        Self {
            misspelled: false,
            suggestions: Vec::new(),
        }
    }
}

pub fn install(window: &WebviewWindow) {
    let emitter = window.clone();
    let _ = window.with_webview(move |webview| {
        // SAFETY: COM calls on the WebView2 controller, made on the thread that owns it.
        unsafe {
            let Ok(core) = webview.controller().CoreWebView2() else {
                return;
            };
            let Ok(core) = core.cast::<ICoreWebView2_11>() else {
                return;
            };
            let handler = ContextMenuRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                // If the answer can't be read, the page draws its own menu, as for any other click.
                let route = route(&args).unwrap_or(Route {
                    native: false,
                    spelling: false,
                });
                if !route.native {
                    args.SetHandled(true)?;
                }
                let _ = emitter.emit(ROUTE, route);
                Ok(())
            }));
            let mut token = 0i64;
            let _ = core.add_ContextMenuRequested(&handler, &mut token);
        }
    });
}

/// Decides what a right-click shows. The native menu only for a misspelled word when Windows has
/// no spell checker to make the suggestions.
unsafe fn route(args: &ICoreWebView2ContextMenuRequestedEventArgs) -> windows::core::Result<Route> {
    let items = unsafe { args.MenuItems()? };
    let names = unsafe { item_names(&items)? };
    // The runtime calls them "spellcheck"; the documentation says "spellCheck".
    let spelling = names.iter().any(|name| name.eq_ignore_ascii_case("spellcheck"));
    if !spelling || speller_available() {
        return Ok(Route {
            native: false,
            spelling,
        });
    }
    // Remove from the end so indices stay valid.
    for (index, name) in names.iter().enumerate().rev() {
        if DROPPED.contains(&name.as_str()) {
            unsafe { items.RemoveValueAtIndex(index as u32)? };
        }
    }
    Ok(Route {
        native: true,
        spelling,
    })
}

unsafe fn item_names(items: &ICoreWebView2ContextMenuItemCollection) -> windows::core::Result<Vec<String>> {
    let mut count = 0u32;
    unsafe { items.Count(&mut count)? };
    let mut names = Vec::with_capacity(count as usize);
    for index in 0..count {
        let item = unsafe { items.GetValueAtIndex(index)? };
        let mut name = PWSTR::null();
        unsafe { item.Name(&mut name)? };
        names.push(take_pwstr(name));
    }
    Ok(names)
}

/// The suggestions for one word, for the menu the page is drawing. Runs on the window's thread
/// (a synchronous command), where the spell checker lives.
#[tauri::command]
pub fn spell_suggest(word: String) -> Spelling {
    let word = word.trim();
    if word.is_empty() || word.chars().count() > MAX_WORD_CHARS || word.chars().any(char::is_whitespace) {
        return Spelling::none();
    }
    spell_word(word).unwrap_or_else(Spelling::none)
}

/// True when this thread has a Windows spell checker.
fn speller_available() -> bool {
    with_speller(|_| Some(())).is_some()
}

/// Runs `check` with this thread's spell checker, making it on first use. None when there is none.
fn with_speller<T>(check: impl FnOnce(&ISpellChecker) -> Option<T>) -> Option<T> {
    SPELLER.with(|cell| {
        let mut cell = cell.try_borrow_mut().ok()?;
        let speller = cell.get_or_insert_with(create_speller);
        check(speller.as_ref()?)
    })
}

/// Makes the spell checker for the user's Windows language, or for English when Windows has none
/// for that language.
fn create_speller() -> Option<ISpellChecker> {
    // SAFETY: the COM objects are made on this thread and are used only on this thread.
    unsafe {
        let factory: ISpellCheckerFactory =
            CoCreateInstance(&SpellCheckerFactory, None, CLSCTX_INPROC_SERVER).ok()?;
        for tag in [user_locale(), "en-US".to_owned()] {
            let tag = HSTRING::from(tag.as_str());
            if factory.IsSupported(&tag).is_ok_and(|yes| yes.0 != 0) {
                return factory.CreateSpellChecker(&tag).ok();
            }
        }
        None
    }
}

/// The user's Windows locale (`en-CA`), or `en-US` when Windows doesn't say.
fn user_locale() -> String {
    let mut name = [0u16; 85];
    // SAFETY: Windows writes at most the buffer's length.
    let written = unsafe { GetUserDefaultLocaleName(&mut name) };
    if written <= 1 {
        return "en-US".to_owned();
    }
    String::from_utf16_lossy(&name[..(written as usize) - 1])
}

/// Checks one word and lists its replacements, best first. None when there is no spell checker.
fn spell_word(word: &str) -> Option<Spelling> {
    with_speller(|speller| {
        let text = HSTRING::from(word);
        // SAFETY: the speller belongs to this thread (see SPELLER); the calls only read `text`.
        unsafe {
            let errors = speller.Check(&text).ok()?;
            let mut first: Option<ISpellingError> = None;
            let misspelled = errors.Next(&mut first).is_ok() && first.is_some();
            let mut suggestions = Vec::new();
            if misspelled {
                if let Ok(list) = speller.Suggest(&text) {
                    while suggestions.len() < MAX_SUGGESTIONS {
                        let mut slot = [PWSTR::null()];
                        let mut fetched = 0u32;
                        if list.Next(&mut slot, Some(&mut fetched as *mut u32)).is_err() || fetched == 0 {
                            break;
                        }
                        if !slot[0].is_null() {
                            suggestions.push(take_pwstr(slot[0]));
                        }
                    }
                }
            }
            Some(Spelling {
                misspelled,
                suggestions,
            })
        }
    })
}
