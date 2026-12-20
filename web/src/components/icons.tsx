// Icons as inline SVG. Brand marks use their official monochrome shapes and
// take the current text colour, so the design can tint them freely.

import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & { title?: string };

function Svg({ title, children, viewBox = "0 0 24 24", ...rest }: IconProps & { children: React.ReactNode }) {
  return (
    <svg viewBox={viewBox} width="1em" height="1em" fill="currentColor" role={title ? "img" : undefined} aria-hidden={title ? undefined : true} {...rest}>
      {title ? <title>{title}</title> : null}
      {children}
    </svg>
  );
}

export const GitHubIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
  </Svg>
);

export const TelegramIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z" />
  </Svg>
);

export const XIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M14.234 10.162 22.977 0h-2.072l-7.591 8.824L7.251 0H.258l9.168 13.343L.258 24H2.33l8.016-9.318L16.749 24h6.993zm-2.837 3.299-.929-1.329L3.076 1.56h3.182l5.965 8.532.929 1.329 7.754 11.09h-3.182z" />
  </Svg>
);

export const ClaudeIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z" />
  </Svg>
);

/** Raeto's mark: the open ring, the centre point and its green dot (the one colour it keeps). */
export const RaetoIcon = (p: IconProps) => (
  <Svg viewBox="0 0 32 32" {...p}>
    <path d="M23.42 8.58A10.5 10.5 0 1 0 26.5 16" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" fill="none" />
    <circle cx="16" cy="16" r="3.2" />
    <circle cx="27" cy="9" r="3" fill="#5FA37A" />
  </Svg>
);

/** Moth's mark: its pixel moth, from runmoth.ai, in one colour. */
export const MothIcon = (p: IconProps) => (
  <Svg viewBox="2 2 60 60" {...p}>
    <path d="M21.1 18.3h2.2v2.2h-2.2zM21.1 21.1h2.2v2.2h-2.2zM23.9 18.3h2.2v2.2h-2.2zM23.9 21.1h2.2v2.2h-2.2zM37.9 18.3h2.2v2.2h-2.2zM37.9 21.1h2.2v2.2h-2.2zM40.7 18.3h2.2v2.2h-2.2zM40.7 21.1h2.2v2.2h-2.2zM4.3 23.9h2.2v2.2h-2.2zM4.3 26.7h2.2v2.2h-2.2zM7.1 23.9h2.2v2.2h-2.2zM7.1 26.7h2.2v2.2h-2.2zM9.9 23.9h2.2v2.2h-2.2zM9.9 26.7h2.2v2.2h-2.2zM12.7 23.9h2.2v2.2h-2.2zM12.7 26.7h2.2v2.2h-2.2zM26.7 23.9h2.2v2.2h-2.2zM26.7 26.7h2.2v2.2h-2.2zM29.5 23.9h2.2v2.2h-2.2zM29.5 26.7h2.2v2.2h-2.2zM32.3 23.9h2.2v2.2h-2.2zM32.3 26.7h2.2v2.2h-2.2zM35.1 23.9h2.2v2.2h-2.2zM35.1 26.7h2.2v2.2h-2.2zM49.1 23.9h2.2v2.2h-2.2zM49.1 26.7h2.2v2.2h-2.2zM51.9 23.9h2.2v2.2h-2.2zM51.9 26.7h2.2v2.2h-2.2zM54.7 23.9h2.2v2.2h-2.2zM54.7 26.7h2.2v2.2h-2.2zM57.5 23.9h2.2v2.2h-2.2zM57.5 26.7h2.2v2.2h-2.2zM4.3 29.5h2.2v2.2h-2.2zM4.3 32.3h2.2v2.2h-2.2zM7.1 29.5h2.2v2.2h-2.2zM7.1 32.3h2.2v2.2h-2.2zM9.9 29.5h2.2v2.2h-2.2zM9.9 32.3h2.2v2.2h-2.2zM12.7 29.5h2.2v2.2h-2.2zM12.7 32.3h2.2v2.2h-2.2zM15.5 29.5h2.2v2.2h-2.2zM15.5 32.3h2.2v2.2h-2.2zM18.3 29.5h2.2v2.2h-2.2zM18.3 32.3h2.2v2.2h-2.2zM21.1 29.5h2.2v2.2h-2.2zM21.1 32.3h2.2v2.2h-2.2zM23.9 29.5h2.2v2.2h-2.2zM23.9 32.3h2.2v2.2h-2.2zM26.7 29.5h2.2v2.2h-2.2zM26.7 32.3h2.2v2.2h-2.2zM29.5 29.5h2.2v2.2h-2.2zM29.5 32.3h2.2v2.2h-2.2zM32.3 29.5h2.2v2.2h-2.2zM32.3 32.3h2.2v2.2h-2.2zM35.1 29.5h2.2v2.2h-2.2zM35.1 32.3h2.2v2.2h-2.2zM37.9 29.5h2.2v2.2h-2.2zM37.9 32.3h2.2v2.2h-2.2zM40.7 29.5h2.2v2.2h-2.2zM40.7 32.3h2.2v2.2h-2.2zM43.5 29.5h2.2v2.2h-2.2zM43.5 32.3h2.2v2.2h-2.2zM46.3 29.5h2.2v2.2h-2.2zM46.3 32.3h2.2v2.2h-2.2zM49.1 29.5h2.2v2.2h-2.2zM49.1 32.3h2.2v2.2h-2.2zM51.9 29.5h2.2v2.2h-2.2zM51.9 32.3h2.2v2.2h-2.2zM54.7 29.5h2.2v2.2h-2.2zM54.7 32.3h2.2v2.2h-2.2zM57.5 29.5h2.2v2.2h-2.2zM57.5 32.3h2.2v2.2h-2.2zM9.9 35.1h2.2v2.2h-2.2zM9.9 37.9h2.2v2.2h-2.2zM12.7 35.1h2.2v2.2h-2.2zM12.7 37.9h2.2v2.2h-2.2zM15.5 35.1h2.2v2.2h-2.2zM15.5 37.9h2.2v2.2h-2.2zM18.3 35.1h2.2v2.2h-2.2zM18.3 37.9h2.2v2.2h-2.2zM21.1 35.1h2.2v2.2h-2.2zM21.1 37.9h2.2v2.2h-2.2zM23.9 35.1h2.2v2.2h-2.2zM23.9 37.9h2.2v2.2h-2.2zM26.7 35.1h2.2v2.2h-2.2zM26.7 37.9h2.2v2.2h-2.2zM29.5 35.1h2.2v2.2h-2.2zM29.5 37.9h2.2v2.2h-2.2zM32.3 35.1h2.2v2.2h-2.2zM32.3 37.9h2.2v2.2h-2.2zM35.1 35.1h2.2v2.2h-2.2zM35.1 37.9h2.2v2.2h-2.2zM37.9 35.1h2.2v2.2h-2.2zM37.9 37.9h2.2v2.2h-2.2zM40.7 35.1h2.2v2.2h-2.2zM40.7 37.9h2.2v2.2h-2.2zM43.5 35.1h2.2v2.2h-2.2zM43.5 37.9h2.2v2.2h-2.2zM46.3 35.1h2.2v2.2h-2.2zM46.3 37.9h2.2v2.2h-2.2zM49.1 35.1h2.2v2.2h-2.2zM49.1 37.9h2.2v2.2h-2.2zM51.9 35.1h2.2v2.2h-2.2zM51.9 37.9h2.2v2.2h-2.2zM15.5 40.7h2.2v2.2h-2.2zM15.5 43.5h2.2v2.2h-2.2zM18.3 40.7h2.2v2.2h-2.2zM18.3 43.5h2.2v2.2h-2.2zM26.7 40.7h2.2v2.2h-2.2zM26.7 43.5h2.2v2.2h-2.2zM29.5 40.7h2.2v2.2h-2.2zM29.5 43.5h2.2v2.2h-2.2zM32.3 40.7h2.2v2.2h-2.2zM32.3 43.5h2.2v2.2h-2.2zM35.1 40.7h2.2v2.2h-2.2zM35.1 43.5h2.2v2.2h-2.2zM43.5 40.7h2.2v2.2h-2.2zM43.5 43.5h2.2v2.2h-2.2zM46.3 40.7h2.2v2.2h-2.2zM46.3 43.5h2.2v2.2h-2.2z" />
  </Svg>
);

export const ChatGptIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z" />
  </Svg>
);

export const GeminiIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z" />
  </Svg>
);

export const GrokIcon = (p: IconProps) => (
  <Svg {...p}>
    <path fillRule="evenodd" d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815" />
  </Svg>
);

export const PerplexityIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M19.785 0v7.272H22.5V17.62h-2.935V24l-7.037-6.194v6.145h-1.091v-6.152L4.392 24v-6.465H1.5V7.188h2.884V0l7.053 6.494V.19h1.09v6.49L19.786 0zm-7.257 9.044v7.319l5.946 5.234V14.44l-5.946-5.397zm-1.099-.08l-5.946 5.398v7.235l5.946-5.234V8.965zm8.136 7.58h1.844V8.349H13.46l6.105 5.54v2.655zm-8.982-8.28H2.59v8.195h1.8v-2.576l6.192-5.62zM5.475 2.476v4.71h5.115l-5.115-4.71zm13.219 0l-5.115 4.71h5.115v-4.71z" />
  </Svg>
);

export const CursorIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23" />
  </Svg>
);

export const McpIcon = (p: IconProps) => (
  <Svg {...p}>
    <path d="M13.85 0a4.16 4.16 0 0 0-2.95 1.217L1.456 10.66a.835.835 0 0 0 0 1.18.835.835 0 0 0 1.18 0l9.442-9.442a2.49 2.49 0 0 1 3.541 0 2.49 2.49 0 0 1 0 3.541L8.59 12.97l-.1.1a.835.835 0 0 0 0 1.18.835.835 0 0 0 1.18 0l.1-.098 7.03-7.034a2.49 2.49 0 0 1 3.542 0l.049.05a2.49 2.49 0 0 1 0 3.54l-8.54 8.54a1.96 1.96 0 0 0 0 2.755l1.753 1.753a.835.835 0 0 0 1.18 0 .835.835 0 0 0 0-1.18l-1.753-1.753a.266.266 0 0 1 0-.394l8.54-8.54a4.185 4.185 0 0 0 0-5.9l-.05-.05a4.16 4.16 0 0 0-2.95-1.218c-.2 0-.401.02-.6.048a4.17 4.17 0 0 0-1.17-3.552A4.16 4.16 0 0 0 13.85 0m0 3.333a.84.84 0 0 0-.59.245L6.275 10.56a4.186 4.186 0 0 0 0 5.902 4.186 4.186 0 0 0 5.902 0L19.16 9.48a.835.835 0 0 0 0-1.18.835.835 0 0 0-1.18 0l-6.985 6.984a2.49 2.49 0 0 1-3.54 0 2.49 2.49 0 0 1 0-3.54l6.983-6.985a.835.835 0 0 0 0-1.18.84.84 0 0 0-.59-.245" />
  </Svg>
);

// ---------------------------------------------------------------- interface icons (stroke)

function Line({ children, ...p }: IconProps & { children: React.ReactNode }) {
  return (
    <Svg fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" {...p}>
      {children}
    </Svg>
  );
}

export const LockIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="4.5" y="10.5" width="15" height="10" rx="2" />
    <path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" />
  </Line>
);

export const KeyIcon = (p: IconProps) => (
  <Line {...p}>
    <circle cx="8" cy="15" r="4" />
    <path d="m11 12 8.5-8.5M16 7l2.5 2.5M14 9l1.5 1.5" />
  </Line>
);

export const EyeIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" />
    <circle cx="12" cy="12" r="3" />
  </Line>
);

export const SealIcon = (p: IconProps) => (
  <Line {...p}>
    <circle cx="12" cy="12" r="8.5" />
    <circle cx="12" cy="12" r="5" />
    <path d="M12 7v10M7 12h10" />
  </Line>
);

export const FolderIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z" />
  </Line>
);

export const ImportIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M12 3.5v11M7.5 10l4.5 4.5 4.5-4.5M4.5 16.5v2a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-2" />
  </Line>
);

export const CopyIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
    <path d="M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" />
  </Line>
);

export const CheckIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="m5 12.5 4.5 4.5L19 7.5" />
  </Line>
);

export const CloseIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M6 6l12 12M18 6 6 18" />
  </Line>
);

export const MenuIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M4 7h16M4 12h16M4 17h16" />
  </Line>
);

export const ArrowIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M5 12h14M13 6l6 6-6 6" />
  </Line>
);

export const PlusIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M12 5v14M5 12h14" />
  </Line>
);

export const SearchIcon = (p: IconProps) => (
  <Line {...p}>
    <circle cx="11" cy="11" r="6.5" />
    <path d="m16 16 4.5 4.5" />
  </Line>
);

export const PasskeyIcon = (p: IconProps) => (
  <Line {...p}>
    <circle cx="9" cy="8" r="4" />
    <path d="M2.5 20a6.5 6.5 0 0 1 11-4.7" />
    <circle cx="18" cy="14" r="2.5" />
    <path d="M18 16.5V21l1.5-1-1.5-1" />
  </Line>
);

export const WalletIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M4 7.5a2 2 0 0 1 2-2h11.5v3" />
    <rect x="4" y="8.5" width="16.5" height="11" rx="2" />
    <circle cx="16.5" cy="14" r="1.2" />
  </Line>
);

export const PhraseIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
    <path d="M7 9h4M13 9h4M7 12h4M13 12h4M7 15h4M13 15h4" />
  </Line>
);

export const ChevronIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="m6 9 6 6 6-6" />
  </Line>
);

export const ServerIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="3.5" y="4.5" width="17" height="6.5" rx="1.5" />
    <rect x="3.5" y="13" width="17" height="6.5" rx="1.5" />
    <path d="M7 7.75h.2M7 16.25h.2M11 7.75h6M11 16.25h6" />
  </Line>
);

export const CodeIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="m8.5 7-5 5 5 5M15.5 7l5 5-5 5M13.5 4.5l-3 15" />
  </Line>
);

export const ShieldIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M12 3.5 5 6v5.5c0 4.3 2.9 7.4 7 9 4.1-1.6 7-4.7 7-9V6Z" />
    <path d="m9 12 2.2 2.2L15 10.4" />
  </Line>
);

export const TerminalIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="3" y="4.5" width="18" height="15" rx="2" />
    <path d="m7 9.5 3 2.5-3 2.5M12.5 15H17" />
  </Line>
);

export const EditorIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="3" y="4.5" width="18" height="15" rx="2" />
    <path d="M3 8.5h18M8 8.5v11M11 12.5h6M11 15.5h4" />
  </Line>
);

export const ClockIcon = (p: IconProps) => (
  <Line {...p}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 2" />
  </Line>
);

export const DeviceIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="3.5" y="5" width="17" height="11" rx="1.5" />
    <path d="M2 19.5h20M10 16v3.5M14 16v3.5" />
  </Line>
);

export const BookIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M5 4.5h10.5a3 3 0 0 1 3 3v12H8a3 3 0 0 1-3-3Z" />
    <path d="M5 16.5a3 3 0 0 1 3-3h10.5M9 8.5h5.5" />
  </Line>
);

export const InboxIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M3.5 13.5 6 5.5h12l2.5 8v4a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z" />
    <path d="M3.5 13.5h5l1.5 2.5h4l1.5-2.5h5" />
  </Line>
);

export const ShareIcon = (p: IconProps) => (
  <Line {...p}>
    <circle cx="6.5" cy="12" r="2.5" />
    <circle cx="17.5" cy="6" r="2.5" />
    <circle cx="17.5" cy="18" r="2.5" />
    <path d="m8.7 10.8 6.6-3.6M8.7 13.2l6.6 3.6" />
  </Line>
);

export const CardIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="3.5" y="5.5" width="17" height="13" rx="1.5" />
    <circle cx="9" cy="11" r="2" />
    <path d="M6 15.5c.6-1.4 1.7-2 3-2s2.4.6 3 2M14 10h3.5M14 13h3.5" />
  </Line>
);

export const TimelineIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M6 4v16" />
    <circle cx="6" cy="7" r="1.5" />
    <circle cx="6" cy="12" r="1.5" />
    <circle cx="6" cy="17" r="1.5" />
    <path d="M10 7h9M10 12h7M10 17h9" />
  </Line>
);

export const ExtensionIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M9 4.5a2 2 0 0 1 4 0v1.5h4a1.5 1.5 0 0 1 1.5 1.5v3.5H17a2 2 0 0 0 0 4h1.5v3.5A1.5 1.5 0 0 1 17 20H7a1.5 1.5 0 0 1-1.5-1.5V15H7a2 2 0 0 0 0-4H5.5V7.5A1.5 1.5 0 0 1 7 6h2Z" />
  </Line>
);

export const GlobeIcon = (p: IconProps) => (
  <Line {...p}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M3.5 12h17M12 3.5c2.5 2.5 3.5 5.5 3.5 8.5s-1 6-3.5 8.5c-2.5-2.5-3.5-5.5-3.5-8.5s1-6 3.5-8.5Z" />
  </Line>
);

export const MailIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="3" y="5.5" width="18" height="13" rx="1.5" />
    <path d="m3.5 7 8.5 6.5L20.5 7" />
  </Line>
);

export const CalendarIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="3.5" y="5" width="17" height="15" rx="1.5" />
    <path d="M3.5 9.5h17M8 3v4M16 3v4M8 13.5h2M14 13.5h2M8 16.5h2" />
  </Line>
);

export const GemIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M12 2.5 18.5 8 16 20.5 12 21.5 8 20.5 5.5 8Z" />
    <path d="M5.5 8 12 11l6.5-3M12 11v10.5" />
  </Line>
);

export const PageIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M6 3.5h8.5L19 8v12.5H6Z" />
    <path d="M14.5 3.5V8H19M9 12h7M9 15.5h5" />
  </Line>
);

export const PhoneIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="6.5" y="2.5" width="11" height="19" rx="2.5" />
    <path d="M10.5 18.5h3" />
  </Line>
);

export const CameraIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M3.5 8.5a2 2 0 0 1 2-2h2l1.5-2h6l1.5 2h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z" />
    <circle cx="12" cy="13" r="3.5" />
  </Line>
);

export const AgentIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="4.5" y="7.5" width="15" height="11" rx="3" />
    <path d="M12 7.5v-3M9.5 12.5v1M14.5 12.5v1M2.5 12v2M21.5 12v2" />
  </Line>
);

export const TeamIcon = (p: IconProps) => (
  <Line {...p}>
    <circle cx="9" cy="8.5" r="3" />
    <circle cx="16.5" cy="9.5" r="2.5" />
    <path d="M3.5 19a5.5 5.5 0 0 1 11 0M14 14.2a4.5 4.5 0 0 1 6.5 4.3" />
  </Line>
);

export const HourglassIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M6.5 3.5h11M6.5 20.5h11M7.5 3.5c0 4.5 4.5 5.5 4.5 8.5s-4.5 4-4.5 8.5M16.5 3.5c0 4.5-4.5 5.5-4.5 8.5s4.5 4 4.5 8.5" />
  </Line>
);

export const CertificateIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="3.5" y="4.5" width="17" height="12" rx="1.5" />
    <path d="M7 8.5h10M7 11.5h6" />
    <circle cx="16" cy="17.5" r="2.5" />
    <path d="m14.8 19.7-.8 2.3 2-1 2 1-.8-2.3" />
  </Line>
);

export const QrIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1" />
    <rect x="14" y="3.5" width="6.5" height="6.5" rx="1" />
    <rect x="3.5" y="14" width="6.5" height="6.5" rx="1" />
    <path d="M14 14h2.5v2.5M20.5 14v6.5h-3M14 18.5v2" />
  </Line>
);

export const ChatIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M4 5.5h16v10H10l-4.5 4v-4H4Z" />
    <path d="M8 9.5h8M8 12.5h5" />
  </Line>
);

export const DriveIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M8.5 3.5h7l6 10.5-3.5 6h-12L2.5 14Z" />
    <path d="M8.5 3.5 15 14.5H2.5M15.5 3.5 9 14.5M18 20l-3-5.5" />
  </Line>
);

export const MeetingIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="3" y="6" width="12.5" height="11" rx="2" />
    <path d="m15.5 10.5 5.5-3v9l-5.5-3" />
    <path d="M6.5 10h5.5M6.5 13h3.5" />
  </Line>
);

export const SyncIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M19.5 9.5A7.5 7.5 0 0 0 6 6.5L4.5 8M4.5 14.5A7.5 7.5 0 0 0 18 17.5l1.5-1.5" />
    <path d="M4.5 4v4h4M19.5 20v-4h-4" />
  </Line>
);

export const PublicIcon = (p: IconProps) => (
  <Line {...p}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M3.5 12h17M12 3.5c2.5 2.5 3.5 5.5 3.5 8.5s-1 6-3.5 8.5c-2.5-2.5-3.5-5.5-3.5-8.5s1-6 3.5-8.5Z" />
  </Line>
);

export const MeetIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="2.5" y="6.5" width="8" height="7" rx="2" />
    <rect x="13.5" y="10.5" width="8" height="7" rx="2" />
    <path d="M6.5 13.5v2.5l2.5-2.5M17.5 17.5V20l-2.5-2.5M10.5 9.5h3M10.5 12h3" />
  </Line>
);

export const IdentityIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="3.5" y="5.5" width="17" height="13" rx="2" />
    <circle cx="9" cy="11" r="2.2" />
    <path d="M5.8 16c.6-1.6 1.8-2.4 3.2-2.4s2.6.8 3.2 2.4M14.5 10h3.5M14.5 13h2.5" />
  </Line>
);

export const DraftIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M5.5 3.5h9l4 4v13h-13z" />
    <path d="M14.5 3.5v4h4M8.5 12h7M8.5 15h4" />
    <path d="m13.5 18.5 1.5 1.5 3-3" />
  </Line>
);

export const EmergencyIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="3.5" y="3.5" width="17" height="17" rx="3" />
    <path d="M10 7.5h4v3.5h3.5v4H14v3.5h-4V15H6.5v-4H10z" />
  </Line>
);

export const AgreementIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M5.5 3.5h13v17h-13z" />
    <path d="M8.5 7.5h7M8.5 10.5h7" />
    <path d="M8 16.5c1-1.5 1.8-1.5 2.3 0s1.3 1.5 2.2 0M14 17h2.5" />
  </Line>
);

export const PackIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="m12 3 8 4v10l-8 4-8-4V7z" />
    <path d="m4 7 8 4 8-4M12 11v10" />
  </Line>
);

export const StyleIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M4 20c2-1 4-1 6 0s4 1 6 0" />
    <path d="m14.5 4.5 4 4L9 18H5v-4z" />
  </Line>
);

export const MicIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5v3.5M9 21h6" />
  </Line>
);

export const SpeakerIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" />
    <path d="M15.5 9a4.5 4.5 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11" />
  </Line>
);

export const PersonIcon = (p: IconProps) => (
  <Line {...p}>
    <circle cx="12" cy="8" r="3.5" />
    <path d="M5 20a7 7 0 0 1 14 0" />
  </Line>
);

export const StoryIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M4.5 5.5c2.5-1 5-1 7.5.5 2.5-1.5 5-1.5 7.5-.5v13c-2.5-1-5-1-7.5.5-2.5-1.5-5-1.5-7.5-.5z" />
    <path d="M12 6v13" />
  </Line>
);

export const NodeIcon = (p: IconProps) => (
  <Line {...p}>
    <rect x="3.5" y="4" width="17" height="6" rx="1.5" />
    <rect x="3.5" y="14" width="17" height="6" rx="1.5" />
    <path d="M7 7h.01M7 17h.01M12 10v4" />
  </Line>
);

export const DownloadIcon = (p: IconProps) => (
  <Line {...p}>
    <path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19.5h14" />
  </Line>
);
