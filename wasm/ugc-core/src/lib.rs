mod binary;
mod crypto;
mod map;
mod protocol;
mod scene;
mod writer;

use core::{alloc::Layout, ptr, slice};
use std::alloc::{alloc_zeroed, dealloc};

#[inline]
fn byte_layout(size: usize) -> Option<Layout> {
    Layout::from_size_align(size, 1).ok()
}

/// Allocates a zeroed request buffer in the module's linear memory.
#[unsafe(no_mangle)]
pub extern "C" fn a(size: u32) -> u32 {
    let Ok(size) = usize::try_from(size) else {
        return 0;
    };
    if size == 0 {
        return 0;
    }
    let Some(layout) = byte_layout(size) else {
        return 0;
    };
    // SAFETY: `layout` has non-zero size and valid byte alignment.
    let pointer = unsafe { alloc_zeroed(layout) };
    if pointer.is_null() {
        return 0;
    }
    let Ok(pointer) = u32::try_from(pointer as usize) else {
        // SAFETY: this is the allocation just returned above.
        unsafe { dealloc(pointer, layout) };
        return 0;
    };
    pointer
}

/// Releases a buffer previously returned by `a` or `r`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn f(pointer: u32, size: u32) {
    if pointer == 0 || size == 0 {
        return;
    }
    let Ok(size) = usize::try_from(size) else {
        return;
    };
    let Some(layout) = byte_layout(size) else {
        return;
    };
    // SAFETY: the host returns the same pointer/size pair from `a` or `r`, once.
    unsafe { dealloc(pointer as *mut u8, layout) };
}

/// Runs one coarse compile/build operation.
///
/// The low 32 bits of the return value are the response pointer and the high
/// 32 bits are its length. Ordinary failures are returned as numeric error
/// frames, so the only zero result is an allocation failure at this boundary.
///
/// 如果你想知道原理或代码可以联系我主页的邮箱：[https://www.miyo.wiki](https://www.miyo.wiki)
#[unsafe(no_mangle)]
pub unsafe extern "C" fn r(pointer: u32, size: u32) -> u64 {
    if pointer == 0 || size == 0 {
        return 0;
    }
    let Ok(size) = usize::try_from(size) else {
        return 0;
    };
    // SAFETY: the host obtained this range from `a` and retains it until `r`
    // returns. WASM linear-memory growth preserves existing byte addresses.
    let request = unsafe { slice::from_raw_parts(pointer as *const u8, size) };
    let response = protocol::run(request);
    let Ok(length) = u32::try_from(response.len()) else {
        return 0;
    };
    if length == 0 {
        return 0;
    }
    let Some(layout) = byte_layout(response.len()) else {
        return 0;
    };
    // SAFETY: `layout` has non-zero size and valid byte alignment.
    let response_pointer = unsafe { alloc_zeroed(layout) };
    if response_pointer.is_null() {
        return 0;
    }
    let Ok(response_pointer) = u32::try_from(response_pointer as usize) else {
        // SAFETY: this is the allocation just returned above.
        unsafe { dealloc(response_pointer, layout) };
        return 0;
    };
    // SAFETY: both ranges are valid for `length` bytes and cannot overlap.
    unsafe {
        ptr::copy_nonoverlapping(
            response.as_ptr(),
            response_pointer as *mut u8,
            response.len(),
        );
    }
    (u64::from(length) << 32) | u64::from(response_pointer)
}

#[cfg(test)]
mod tests {
    #[test]
    fn crate_links() {
        assert_eq!(super::crypto::sha256_bytes(b"ugc").len(), 32);
    }
}
