// A hidden date or number lies within public bounds (open standard, part 8).
//
//   commitment = Poseidon2(kind, value, salt)     kind 1 is a date, 2 a number
//   lo <= value <= hi
//
// value is the encoded date or number (part 8, "Encodings"), salt 31 random
// bytes. bind is a hash of the signed statement the proof belongs to: it ties
// the proof to that statement and to the vault that signed it.

fn hash3(a: Field, b: Field, c: Field) -> Field {
    // Poseidon2 over three inputs, as a sponge of rate 3 with the length in the capacity.
    std::hash::poseidon2_permutation([a, b, c, 3 * 18446744073709551616])[0]
}

fn main(value: u64, salt: Field, bind: pub Field, commitment: pub Field, kind: pub Field, lo: pub u64, hi: pub u64) {
    assert((kind == 1) | (kind == 2), "kind is 1 (date) or 2 (number)");
    assert(hash3(kind, value as Field, salt) == commitment, "the value is not the committed one");
    assert(lo <= value, "the value is below the lower bound");
    assert(value <= hi, "the value is above the upper bound");
    // bind is a public input: the proof holds only for this value of it.
    let _ = bind;
}

#[test]
fn within() {
    let c = hash3(1, 10, 7);
    main(10, 7, 0, c, 1, 5, 10);
}

#[test(should_fail_with = "the value is above the upper bound")]
fn above() {
    let c = hash3(2, 11, 7);
    main(11, 7, 0, c, 2, 5, 10);
}
