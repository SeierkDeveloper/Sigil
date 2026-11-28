// A hidden value is one of a public list, without showing which (open standard, part 8).
//
//   commitment = Poseidon2(3, value, salt)
//   value is one of set[0..32]
//
// value is the hash of the text (part 8, "Encodings"); a list shorter than 32
// repeats its last entry. bind ties the proof to its signed statement.

global SET_SIZE: u32 = 32;

fn hash3(a: Field, b: Field, c: Field) -> Field {
    std::hash::poseidon2_permutation([a, b, c, 3 * 18446744073709551616])[0]
}

fn main(value: Field, salt: Field, bind: pub Field, commitment: pub Field, set: pub [Field; SET_SIZE]) {
    assert(hash3(3, value, salt) == commitment, "the value is not the committed one");
    let mut product: Field = 1;
    for i in 0..SET_SIZE {
        product *= value - set[i];
    }
    assert(product == 0, "the value is not in the list");
    let _ = bind;
}

#[test]
fn in_list() {
    let mut set = [5; SET_SIZE];
    set[0] = 9;
    main(9, 2, 0, hash3(3, 9, 2), set);
}

#[test(should_fail_with = "the value is not in the list")]
fn not_in_list() {
    main(4, 2, 0, hash3(3, 4, 2), [5; SET_SIZE]);
}
