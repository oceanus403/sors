export function BrandLink() {
  return <a className="brand" href="#/" aria-label="Sors markets">
    <img src={`${import.meta.env.BASE_URL}brand/lockup-light.svg`} width="78" height="28" alt="" />
  </a>;
}
