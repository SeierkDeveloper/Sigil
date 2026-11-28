// The prover holds the key of a team space, as it is now, without showing which
// member it is or when it joined (open standard, part 8).
//
//   tag = Poseidon2(4, space, key)
//
// key is derived from the space key of the current epoch, space is the hash of
// the space's id; the site keeps the tag of each epoch. bind ties the proof to
// its signed statement.

fn hash3(a: Field, b: Field, c: Field) -> Field {
    std::hash::poseidon2_permutation([a, b, c, 3 * 18446744073709551616])[0]
}

fn main(key: Field, bind: pub Field, space: pub Field, tag: pub Field) {
    assert(hash3(4, space, key) == tag, "this key is not the space's");
    let _ = bind;
}

#[test]
fn holds_key() {
    main(77, 0, 3, hash3(4, 3, 77));
}

#[test(should_fail_with = "this key is not the space's")]
fn wrong_key() {
    main(78, 0, 3, hash3(4, 3, 77));
}
